// The harness server (DESIGN.md §5, §12): the session ledger + capability
// broker + agent loop behind an HTTP/WebSocket API. Embedded in the binary —
// `sah serve` on a laptop IS a multiplayer server. No cloud anywhere.
//
// Identity: every connection carries a bearer token bound to exactly one
// principal. The host mints the owner token at startup; guests join via
// expiring join tokens (URL + QR at the CLI layer). With an IdentityVerifier
// configured (the org gateway's registry), a join must also present a
// per-user identity token and the principal derives from THAT — a typed name
// is never trusted where a verifier exists.

import {
  AgentLoop,
  CapabilityBroker,
  Ledger,
  LedgerCursor,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  parseImages,
  type ImageAttachment,
  AttachmentStore,
  FileError,
  fileMeta,
  imageBytes,
  parseFiles,
  sendDigest,
  visibleText,
  type FileAttachment,
  type FileMeta,
  type FileRef,
  parseEffort,
  nativeEffort,
  EffortUnsupported,
  effortChoices,
  effortSends,
  isEffortChoice,
  type EffortChoice,
  type SessionEffortSelection,
  updateEffort,
  type Effort,
  type EffortCommand,
  type EffortSettings,
  roleAllows,
  nativePreview,
  timelineProjection,
  type ApprovalDecision,
  type ApprovalRequest,
  type IdentityVerifier,
  type LedgerEvent,
  type LedgerLike,
  type Principal,
  type SessionAction,
  type SessionRole,
  type ToolDef,
  type UserPrincipal,
  type QueueWake,
  InitiatorRefused,
  NoAccount,
  NoModelOutput,
  tokensOf,
} from "@secondaxis/core";
import { createHash, randomBytes } from "node:crypto";

/** A keyed human send handed to an agent inbox: the client key and the body identity the host compares on retry. */
export interface KeyedSend {
  requestKey: string;
  digest: string;
}

/** Who may inspect or set effort from an agent turn, decided by the host
 *  (grant, verified origin, reporting tree), never by message text. */
export type EffortAuthority =
  | { refused: string }
  | {
      /** The registered agent of the acting session. */
      actor: string;
      /** Agents it may target: its reporting subtree, or "all" on the orchestrator's owner path. */
      scope: "all" | string[];
      /** May address @* (current agents plus the Factory default). */
      wildcard: boolean;
      /** The turn carries the owner's request through a verified delegation. */
      delegated: boolean;
    };

/** A Factory teammate's standing in one agent chat, from the host's own team record (docs/factory-team.md). */
export type MemberTurns = { ok: true } | { ok: false; code: string; message: string };

/** What anyone else gets who asks for the owner's own chat. An app from before the chat was closed shows this sentence. */
export const OWNERS_CHAT = "This is the owner's own chat with the Orchestrator. Only the owner can open it.";

/** Who has one chat open right now, from live event sockets. Never stored. */
export interface PresentRow { principal: string; name: string; role: SessionRole }

export interface ServerOpts {
  /** A personal subscription may never be spent by an invited driver. Only a
   *  Factory agent chat takes a teammate's message, and the agent host runs it
   *  on that teammate's own account (agents.memberRole). */
  ownerTurnsOnly?: boolean;
  /** Member bearers that outlive a host restart (docs/factory-team.md). The store keeps only a hash of each
   *  bearer, answers null for anyone who is no longer an active member, and drops a member's on removal. */
  grants?: {
    save(bearer: string, principal: Principal): void;
    find(bearer: string): Principal | null;
    /** The bearer was used; the store decides when to record it. */
    used(bearer: string): void;
  };
  /** Takes what this person may not read out of anything the host sends them: other people's addresses
   *  (docs/factory-team.md). Undefined: nothing to take out. */
  redactFor?(principal: string, path?: string): ((text: string) => string) | undefined;
  /** An event as this person may read it. */
  eventFor?(principal: string, evt: LedgerEvent): LedgerEvent;
  /** Someone is here: at most once a minute for each person, and when their last live socket closes. */
  onSeen?(principal: string): void;
  agents?: {
    /** A Factory teammate's role in this session: "driver" in an agent chat
     *  while they are an active member, else null. Computed per request from
     *  the team record, never stored per chat. The owner is never asked. */
    memberRole?(session: string, principal: Principal): SessionRole | null;
    /** The owner's own chat with the Orchestrator. Nobody else opens it, whatever the record says about who joined it. */
    ownersChat?(session: string): boolean;
    /** An event of an agent chat as this person may read it, without what is put to somebody else. null: nothing of it. */
    eventFor?(principal: string, evt: LedgerEvent): LedgerEvent | null;
    /** GET /agents for a teammate: the narrowed rows they may see, or undefined when they may not. */
    memberAgents?(principal: Principal): unknown[] | undefined;
    /** Whether a teammate's message in this chat would run a turn, and why not. */
    memberTurns?(session: string, principal: Principal): MemberTurns;
    /** The owner decided this approval. A job's card and a call that went on without the answer follow from it. */
    approvalResolved?(approvalId: string): void;
    control(req: Request): Promise<Response>;
    webhook(name: string, req: Request): Promise<Response>;
    /** The Factory's effort default for agents without their own; null clears it. */
    effortDefault?(next?: EffortSettings | null): EffortSettings | undefined;
    /** The agent's effort view as listed by GET /agents. */
    effortOf?(name: string): unknown;
    /** The Factory agent whose session this is, from the host's own map. */
    agentOfSession?(sessionId: string): string | undefined;
    /** Why nobody can write in this chat any more: its teammate left. It stays readable for the owner. */
    endedChat?(sessionId: string): string | undefined;
    /** Whether this session's agent is offered the effort tool. */
    effortManager?(session: string): boolean;
    /** The host's effort decision for this session's current turn author. */
    effortAuthority?(session: string, author: Principal): EffortAuthority;
    /** GET and PATCH /agents/settings: what the owner decides about this project's agents. */
    settingsRoute?(req: Request): Promise<Response>;
    /** When a job's approval was asked for, in ms. */
    approvalFiledAt?(approvalId: string): number | undefined;
    /** Owner view and controls for one agent's monitors. */
    monitorRoute?(name: string, id: string | undefined, req: Request): Promise<Response>;
    /** Owner view: every agent's monitors in one list. */
    allMonitors?(): Response;
    /** `send` is present for a keyed human send. An inbox that implements
     *  keyedInputs persists send.requestKey and send.digest on the pending
     *  job, runs it through submit(..., { requestKey }) or steerInput(), and
     *  reports a job that will never run through inputDropped(). */
    ownerMessage(session: string, principal: Principal, text: string, images?: ImageAttachment[], send?: KeyedSend, files?: FileAttachment[]): Response | undefined;
    /** #1607: this agent session's inbox stores and delivers `files` (parsed,
     *  limit-checked, not yet stored) passed to ownerMessage. Without it, a
     *  send with files to an agent session is refused and the session declares
     *  no file capability. */
    filesFor?(session: string): boolean;
    /** Durable keyed inputs of an agent inbox. Present only once the inbox
     *  stamps, drops and lists keyed inputs; its acks then carry pickup:"keyed". */
    keyedInputs?: {
      /** The still-pending input with this key, if any. Survives a host restart. */
      find(session: string, principal: Principal, requestKey: string): { digest: string; position: number } | undefined;
      /** The principal's own pending keyed inputs, oldest first. undefined: not an agent session.
       *  #1631: a send waiting for its images again (#1411) is listed with
       *  state "awaiting_attachment", position null, expiresAt (ms) and its
       *  task; its images are metadata only, and a record written before that
       *  metadata existed has imagesUnknown instead of images. */
      list(session: string, principal: Principal): Array<KeyedInputRow> | undefined;
      /** Remove the principal's own pending input so it never runs. False if unknown or already started;
       *  "delivering" while it is held for the running turn (listed, not removable). */
      remove(session: string, principal: Principal, requestKey: string): "removed" | "delivering" | boolean;
      /** The principal wants one now that the inbox kept until they say so (waits.ready). False if it doesn't wait. */
      sendNow?(session: string, principal: Principal, requestKey: string): boolean;
    };
    /** A person steers the turn that runs in this agent's session: whether it took the message, or undefined for a plain
     *  session. The inbox keeps the message until the turn has read it. */
    steer?(session: string, principal: Principal, text: string): boolean | undefined;
    /** A person stopped the turn that runs in this session. */
    turnStopped?(session: string): void;
    stop(): void;
  };
  /** #1607 file attachments. Present → plain sessions accept `files` and
   *  declare the capability; files are stored in the receiving session's scope. */
  attachments?: AttachmentStore;
  /** Factory settings (team members, credentials, subscriptions, jobs).
   *  Receives the principal resolved from the request's bearer. */
  factories?: (req: Request, principal: Principal, path: string) => Promise<Response>;
  /** This host's Factory id. Scopes the owner's cross-worker approvals view. */
  factoryId?: string;
  /** The host-supervised Factory UI (/web). Reached with the owner bearer only. */
  web?: (req: Request) => Promise<Response>;
  /** Remote clients' Factory API (POST /factory, docs/REMOTE-MACHINES.md): the relay's
   *  /v1/factory body and answers, on this host. Reached with the owner bearer only. */
  factory?: (req: Request) => Promise<Response>;
  /** /mcp and everything below it: agents outside LM (packages/cli/src/outside). It checks who may do what itself. */
  outside?: (req: Request, path: string, who: { person: Principal | null; owner: boolean; port: number | undefined; hostPort: number; stopping: boolean }) => Promise<Response>;
  /** GET /host/stats (task 180): the host machine's system-wide CPU and memory use, for the owner's
   *  sidebar footer. Owner bearer only. Numbers only: no process names, paths or secrets. Absent → 404. */
  hostStats?: () => Promise<Record<string, unknown>>;
  /** Called once, as the host begins to stop. */
  onStopping?: () => void;
  port?: number;
  hostname?: string;
  ledger: Ledger;
  broker: CapabilityBroker;
  /** Builds the per-session loop (provider, tools, memory wiring). Wire the
   *  given awaitApproval as the loop's onApprovalNeeded so HTTP resolution
   *  unblocks in-flight tool calls. */
  makeLoop: (
    sessionId: string,
    ledger: LedgerLike,
    broker: CapabilityBroker,
    awaitApproval: (approvalId: string, signal?: AbortSignal) => Promise<ApprovalDecision>,
    /** Live session roster (owner + everyone who joined) — wire it as the
     *  loop's memory.roster so identity cards cover every participant. */
    roster: () => Principal[],
    /** Set for parallel streams: use opts.workspaceDir (the stream's
     *  isolated worktree) instead of the session default; add extraTools
     *  (merge_stream) and extraSystem (the stream's standing brief) to the
     *  loop's tool set and system blocks. */
    opts?: { workspaceDir?: string; extraTools?: ToolDef[]; extraSystem?: string[]; streamId?: string },
  ) => AgentLoop;
  /** Create an isolated workspace for a parallel stream (git worktree in the
   *  CLI). Absent → streams share the session workspace. */
  createStreamWorkspace?: (sessionId: string, streamId: string) => Promise<{ dir: string } | null>;
  /** Merge a stream's workspace back (git commit + merge in the CLI).
   *  Absent → reported as shared-workspace, nothing to merge. */
  mergeStreamWorkspace?: (
    sessionId: string,
    streamId: string,
  ) => Promise<{ ok: boolean; output: string }>;
  /** The git branch a chat's agent works on, read fresh on every GET /session/:id (#139): the
   *  first of `worked` that is a git checkout (#178: the directories the chat's agent worked in,
   *  latest first, such as a worktree it made itself), else the session's workspace for the main
   *  chat (workspaceDir absent), else that stream's own workspace. A detached HEAD's short SHA;
   *  null outside a repository. Absent → GET /session/:id sends no `branch` fields, as before. */
  workspaceBranch?: (sessionId: string, workspaceDir?: string, worked?: readonly string[]) => string | null;
  /** Summarize a finished stream's transcript for the branch.merged event.
   *  Absent → the stream's last agent message is used. */
  summarizeStream?: (events: LedgerEvent[]) => Promise<string>;
  now?: () => number;
  joinTokenTtlMs?: number;
  /** When set, joins require a per-user identity token and the principal
   *  derives from it — never from a typed name. Absent → legacy solo/LAN
   *  behavior (typed display name), unchanged. */
  identity?: IdentityVerifier;
  /** Fires whenever a principal gains membership in a session — creation,
   *  adoption, or join. Hosted-session wiring uses it to pull the member's
   *  profile (personal contracts) into the session. */
  onMemberAdded?: (sessionId: string, principal: Principal, role: SessionRole) => void;
}

interface JoinToken {
  token: string;
  sessionId: string;
  role: SessionRole;
  expiresAt: number;
  mintedBy: Principal;
}

/** One scheduled input. requestKey and queuedAt are set only for keyed human
 *  sends (HTTP), never for agent or internal inputs. */
interface QueuedInput {
  principal: Principal;
  text: string;
  images?: ImageAttachment[];
  /** Stored attachments (#1607), already in this session's scope. */
  files?: FileRef[];
  internal?: boolean;
  /** The verified human this input's turn works for; each queued input keeps its own. */
  initiator?: UserPrincipal;
  requestKey?: string;
  queuedAt?: number;
  /** Delivered from an agent's durable inbox: its job outlives this process,
   *  so a host shutdown never reports it dropped. */
  durable?: boolean;
  /** A Queue wake: a typed host reference, always internal, never keyed. */
  wake?: QueueWake;
}

interface Stream {
  loop: AgentLoop;
  running: boolean;
  queue: QueuedInput[];
  /** Resolves when the current drain finishes; awaited by in-process callers. */
  idle?: Promise<void>;
  /** "main" for the primary conversation; parallel streams carry cursor + owner. */
  cursor?: LedgerCursor;
  startedBy?: string; // principalKey
  startedByName?: string; // display name for awareness events
  task?: string;
  workspaceDir?: string;
}

function canQueueImages(stream: Stream, images: ImageAttachment[]): boolean {
  return !images.length ||
    images.length + stream.queue.reduce((n, m) => n + (m.images?.length ?? 0), 0) <= MAX_IMAGES;
}

interface SessionMeta {
  members: Map<string, SessionRole>; // principalKey -> role
  streams: Map<string, Stream>; // "main" + parallel streams
  /** Send identities, keyed by stream + principal + requestKey. In memory only. */
  sends: Map<string, SendRecord>;
}

type DropReason = "stopped" | "reset" | "removed" | "failed";

/** What the host remembers about one keyed send, to replay its ack. */
interface SendRecord {
  streamId: string;
  digest: string;
  status: number;
  ack: Record<string, unknown>;
  at: number;
  /** The scheduled input while it may still be queued. */
  item?: QueuedInput | undefined;
  state: "pending" | "started" | "dropped";
  reason?: DropReason;
}

/** Client send identity: 1-128 URL-safe characters. */
const REQUEST_KEY = /^[A-Za-z0-9_-]{1,128}$/;
/** How long a keyed send identity is remembered; also how long an image send
 *  waits for a same-key retry to bring its attachment back (#1411). */
export const SEND_WINDOW_MS = 10 * 60_000;
const SEND_LIMIT = 256;

const imageSize = (image: ImageAttachment) => Buffer.from(image.data, "base64").length;

/** One row of an agent inbox's keyedInputs.list (#1631). */
export interface KeyedInputRow {
  requestKey: string;
  text: string;
  /** Held images, or metadata only for an awaiting row. */
  images?: Array<ImageAttachment | { mediaType: string; size: number }>;
  /** An awaiting row recorded before image metadata was kept: counts unknown. */
  imagesUnknown?: true;
  files?: FileMeta[];
  /** null for an awaiting row: it is not in the delivery order. */
  position: number | null;
  queuedAt: number;
  state?: "awaiting_attachment";
  /** ms since the epoch; the listing emits ISO like queuedAt. */
  expiresAt?: number;
  task?: number;
  /** No account of its author has room for it (task 1494). text says why and how it goes on, for the author alone. since: ms,
   *  ISO in the listing. connect: whether an account has to be connected or one more would help. received: it stands in the
   *  chat already. ready: there is room again, but it waited so long that it goes only when its author says so (sendNow). */
  waits?: { text: string; since: number; connect?: "first" | "another"; times?: { text: string; at: number }[]; received?: true; ready?: true };
}
/** A message.dropped refinement: reason stays one of DropReason for older consumers. */
export interface DropExtra { cause?: "attachment_expired" }
// Body identity for dedupe is core's sendDigest: text, images and (#1607) files.
/** How often stored attachments are swept: expired, dropped past the send window, or of an archived session. */
const ATTACHMENT_GC_MS = 10 * 60_000;

const pkey = (p: Principal) => `${p.kind}:${p.id}`;
const pname = (p: Principal) => (p.kind === "user" ? (p.name ?? p.id) : p.id);

export class HarnessServer {
  private o: ServerOpts;
  private tokens = new Map<string, Principal>(); // bearer -> principal
  private joinTokens = new Map<string, JoinToken>();
  private sessions = new Map<string, SessionMeta>();
  private sockets = new Map<string, Set<{ send: (s: string) => void; close: (code?: number, reason?: string) => void; data: unknown }>>(); // sessionId -> ws set
  private approvalWaiters = new Map<string, (d: ApprovalDecision) => void>();
  /** When each live approval started waiting, for the owner's approvals view. */
  private approvalSince = new Map<string, number>();
  /** #2807: the stream whose loop is waiting on each live approval. In memory
   *  only, kept and dropped with approvalWaiters; the broker record is unchanged. */
  private approvalStream = new Map<string, string>();
  /**
   * Questions the agent has asked and nobody has answered yet.
   *
   * Addressed at a principal, because in a shared session "ask the user" is
   * ambiguous — the useful question usually belongs to one specific person.
   * Anyone in the session may answer (the addressee might be away), but the
   * answer records who actually replied.
   */
  private questions = new Map<
    string,
    { sessionId: string; streamId: string; question: string; of?: string; options?: string[];
      /** Who the asking turn works for; a teammate may answer only their own turn's question, or one addressed to them. */
      initiator?: string;
      resolve: (a: { answer: string; from: Principal }) => void }
  >();
  /** Live event sockets per session and principal key, for presence. In memory only. */
  private present = new Map<string, Map<string, { name: string; role: SessionRole; count: number }>>();
  /** Teammates whose latest presence event in a session is presence.joined (session \0 key). Built lazily from the ledger. */
  private joined = new Map<string, boolean>();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private stopping = false;
  private shutdownTask?: Promise<void>;
  readonly ownerToken: string;
  readonly owner: Principal;
  /** #1607: the attachment store, for an agent inbox that stores its own sends. */
  readonly attachments: AttachmentStore | undefined;
  private attachmentSweep: ReturnType<typeof setInterval> | undefined;

  constructor(opts: ServerOpts & { owner: Principal }) {
    this.o = opts;
    this.owner = opts.owner;
    this.attachments = opts.attachments;
    this.ownerToken = `sah_${randomBytes(24).toString("base64url")}`;
    this.tokens.set(this.ownerToken, opts.owner);
  }

  /** Ends every bearer and live event socket held by this principal, so a
   *  removed member's old session never comes back if they are re-added.
   *  The owner is never revoked here. Returns how many bearers were ended. */
  revokePrincipal(p: Principal): number {
    const key = `${p.kind}:${p.id}`;
    if (key === `${this.owner.kind}:${this.owner.id}`) return 0;
    let n = 0;
    for (const [token, holder] of this.tokens) {
      if (token !== this.ownerToken && `${holder.kind}:${holder.id}` === key) { this.tokens.delete(token); n++; }
    }
    for (const set of this.sockets.values())
      for (const ws of set) if ((ws.data as { principal?: string }).principal === key) ws.close(4401, "access revoked");
    // A removed teammate leaves every agent chat they had joined, on the record.
    for (const sessionId of this.sessions.keys()) {
      if (!this.o.agents?.agentOfSession?.(sessionId) || !this.hasJoined(sessionId, key)) continue;
      this.o.ledger.append(sessionId, { kind: "presence.left", author: p, payload: { reason: "removed" } });
      this.joined.set(sessionId + "\0" + key, false);
    }
    return n;
  }

  /** This principal's role in a served session: stored membership, else a Factory teammate's computed role. */
  roleIn(sessionId: string, principal: Principal): SessionRole | null {
    const meta = this.sessions.get(sessionId);
    if (!meta) return null;
    // Before the stored membership: a restart also restores it from visits made while the chat was still open to everyone.
    if (this.closedTo(sessionId, principal)) return null;
    const stored = meta.members.get(pkey(principal));
    if (stored) return stored;
    if (pkey(principal) === pkey(this.owner)) return null;
    return this.o.agents?.memberRole?.(sessionId, principal) ?? null;
  }

  /** Whether this is the owner's own chat and someone else asks for it. */
  private closedTo(sessionId: string, principal: Principal): boolean {
    return pkey(principal) !== pkey(this.owner) && !!this.o.agents?.ownersChat?.(sessionId);
  }

  /** Whether this teammate's latest presence event in the session is presence.joined. */
  private hasJoined(sessionId: string, key: string): boolean {
    const id = sessionId + "\0" + key;
    let known = this.joined.get(id);
    if (known === undefined) {
      known = false;
      for (const evt of this.o.ledger.events(sessionId))
        if ((evt.kind === "presence.joined" || evt.kind === "presence.left") && pkey(evt.author) === key) known = evt.kind === "presence.joined";
      this.joined.set(id, known);
    }
    return known;
  }

  /** When each person's last request came, and when onSeen last heard of them. */
  private readonly requested = new Map<string, { at: number; told: number }>();
  private saw(principal: string, leaving = false) {
    const now = Date.now(), last = this.requested.get(principal), due = leaving || now - (last?.told ?? 0) >= 60_000;
    this.requested.set(principal, { at: now, told: due ? now : last!.told });
    if (due) this.o.onSeen?.(principal);
  }
  /** Whether this person has LM open: a chat's live events, or a request in the last two minutes. */
  isHere(principal: string) {
    return Date.now() - (this.requested.get(principal)?.at ?? 0) < 120_000 || [...this.present.values()].some((chat) => chat.has(principal));
  }

  /** Who has this chat open now: one row per principal, owner first. */
  presentIn(sessionId: string): PresentRow[] {
    const rows = [...(this.present.get(sessionId) ?? new Map()).entries()]
      .map(([principal, p]) => ({ principal, name: p.name, role: p.role }));
    return rows.sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner") || a.name.localeCompare(b.name));
  }

  /** Count one live socket in or out; a principal's first and last socket change presence for everyone. */
  private presence(sessionId: string, data: { principal?: string; name?: string; role?: SessionRole; author?: Principal }, delta: 1 | -1) {
    const key = data.principal;
    if (!key || !data.role) return;
    let map = this.present.get(sessionId);
    if (!map) this.present.set(sessionId, (map = new Map()));
    const row = map.get(key) ?? { name: data.name ?? key, role: data.role, count: 0 };
    row.count += delta;
    if (row.count > 0) map.set(key, row);
    else map.delete(key);
    const changed = delta === 1 ? row.count === 1 : row.count === 0;
    if (!changed) return;
    if (delta === -1 && ![...this.present.values()].some((chat) => chat.has(key))) this.saw(key, true);
    // A teammate's first visit to an agent chat (or their first after a removal) goes on the record once,
    // so the agent knows who is in the room. Live presence itself is never stored.
    if (delta === 1 && data.author && data.role !== "owner" && !this.sessions.get(sessionId)?.members.has(key) &&
        this.o.agents?.agentOfSession?.(sessionId) && !this.hasJoined(sessionId, key)) {
      this.joined.set(sessionId + "\0" + key, true);
      this.o.ledger.append(sessionId, { kind: "presence.joined", author: data.author, payload: { role: data.role } });
    }
    const frame = JSON.stringify({ type: "presence", present: this.presentIn(sessionId),
      change: { kind: delta === 1 ? "presence.joined" : "presence.left", principal: key, name: row.name } });
    for (const ws of this.sockets.get(sessionId) ?? []) this.tell(ws, frame);
  }
  /** Calls that only the owner has got so far: LM doesn't know yet whether somebody has to decide about them, and what
   *  such a call would do is for that person. By call id, for moments, or as long as an automatic review takes. */
  private readonly undecided = new Map<string, LedgerEvent>();
  /** The call runs, is over, or its approval is on the record. The others get it now, as they may read it. */
  private callDecided(callId: string) {
    const call = this.undecided.get(callId);
    if (!call) return;
    this.undecided.delete(callId);
    for (const ws of this.sockets.get(call.sessionId) ?? [])
      if ((ws.data as { principal?: string }).principal !== pkey(this.owner)) this.tellEvent(ws, call);
  }
  /** Sends one event as the person at this socket may read it, or not at all. */
  private tellEvent(ws: { send: (s: string) => unknown; data: unknown }, evt: LedgerEvent, plain?: string) {
    const who = (ws.data as { principal?: string }).principal;
    if (evt.internal || evt.audience && who !== evt.audience) return;
    if (evt.kind === "tool.call" && who !== pkey(this.owner) && this.undecided.get((evt.payload as { callId: string }).callId)?.id === evt.id) return;
    let shown: LedgerEvent | null = evt;
    if (who !== undefined) {
      // What can't be checked isn't sent. The chat itself goes on.
      try { shown = this.o.agents?.eventFor ? this.o.agents.eventFor(who, evt) : evt; }
      catch (error) {
        console.error("loxomi: an event was not shown to a teammate: " + (error instanceof Error ? error.message : String(error)));
        return;
      }
      if (shown) shown = this.o.eventFor?.(who, shown) ?? shown;
    }
    if (shown) this.tell(ws, plain !== undefined && shown === evt ? plain : JSON.stringify({ type: "event", event: shown }));
  }
  private tell(ws: { send: (s: string) => unknown; data: unknown }, frame: string) {
    const who = (ws.data as { principal?: string }).principal, clean = who === undefined ? undefined : this.o.redactFor?.(who);
    ws.send(clean ? clean(frame) : frame);
  }

  /**
   * Register an already-running session with this server.
   *
   * `POST /session` always mints a fresh session, so a conversation that
   * started life in `secondaxis` chat was invisible to the server even though
   * both read the same ledger. Adoption is what `/serve` uses to promote a
   * live chat to multiplayer without losing its history: the events are
   * already on disk, this just gives the server the membership and the loop.
   */
  adopt(sessionId: string, owner: Principal = this.owner): void {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.members.set(pkey(owner), "owner");
      this.o.onMemberAdded?.(sessionId, owner, "owner");
      return;
    }
    this.registerSession(sessionId, new Map([[pkey(owner), "owner"]]));
    this.o.onMemberAdded?.(sessionId, owner, "owner");
  }

  /** Keep the orchestrator's tools consistent on create, adoption and resume. */
  private registerSession(sessionId: string, members: Map<string, SessionRole>): void {
    const loop = this.o.makeLoop(
      sessionId,
      this.o.ledger,
      this.o.broker,
      (id, signal) => this.awaitApproval(id, signal, "main"),
      this.rosterFor(sessionId),
    );
    loop.onCallRuns = (callId) => this.callDecided(callId);
    if ((loop.agentName === "orchestrator" || this.o.agents?.effortManager?.(sessionId)) &&
        members.get(pkey(this.owner)) === "owner") {
      loop.addTools([{
        spec: {
          name: "effort",
          description: "Inspect or set a worker's effort with /effort @name [high|xhigh|max|ultra|default]. " +
            "One choice applies to both Claude and Codex: high, xhigh, max or ultra (Ultra Code: Claude ultracode, i.e. xhigh " +
            "with workflow orchestration; Codex ultra). Use @* for the Factory default: it applies to new workers and to every " +
            "current agent; /effort @* alone reports every agent. An engine that cannot run the choice refuses the turn " +
            "(code effort_unsupported) instead of using another level. Changes apply on the next turn.",
          inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        },
        grounded: false,
        capability: () => null,
        run: async (input, ctx) => {
          const command = (input as { command?: unknown })?.command;
          if (ctx.sessionId !== sessionId || typeof command !== "string")
            throw new Error("Only the host owner can manage worker effort");
          const agents = this.o.agents;
          // Hosts without a roles decision keep the original owner-only rule.
          const authority: EffortAuthority = agents?.effortAuthority
            ? agents.effortAuthority(sessionId, ctx.author)
            : pkey(ctx.author) === pkey(this.owner) && loop.agentName === "orchestrator"
              ? { actor: loop.agentName, scope: "all", wildcard: true, delegated: false }
              : { refused: "Only the host owner can manage worker effort" };
          if ("refused" in authority) throw new Error(authority.refused);
          return this.authorizedEffort(sessionId, authority, command);
        },
      }]);
    }
    this.sessions.set(sessionId, {
      members,
      streams: new Map([["main", { loop, running: false, queue: [] }]]),
      sends: new Map(),
    });
  }

  /**
   * Rebuild hosted sessions from the ledger after a restart. Membership is
   * replayed from presence.joined events — the same records the live server
   * writes — so a standing org server forgets nothing when it reboots.
   * Sessions with no membership events (solo chats on a shared ledger) are
   * left alone. Returns how many sessions came back.
   */
  resumeSessions(): number {
    let restored = 0;
    for (const s of this.o.ledger.sessions()) {
      if (this.sessions.has(s.id)) continue;
      const members = new Map<string, SessionRole>();
      for (const evt of this.o.ledger.events(s.id)) {
        if (evt.kind !== "presence.joined") continue;
        const role = (evt.payload as { role?: SessionRole } | null)?.role ?? "driver";
        // First write wins, matching the live server: a rejoin never
        // rewrites the role membership was minted with.
        if (!members.has(pkey(evt.author))) members.set(pkey(evt.author), role);
      }
      if (members.size === 0) continue;
      this.registerSession(s.id, members);
      for (const [key, role] of members) {
        const sep = key.indexOf(":");
        this.o.onMemberAdded?.(s.id, { kind: key.slice(0, sep), id: key.slice(sep + 1) } as Principal, role);
      }
      restored++;
    }
    return restored;
  }

  /** Mint a join token without going through HTTP — for an in-process host. */
  mintInvite(sessionId: string, role: SessionRole = "driver", mintedBy: Principal = this.owner): string {
    if (!this.sessions.has(sessionId)) throw new Error(`session ${sessionId} is not served`);
    const token = `join_${randomBytes(18).toString("base64url")}`;
    const now = this.o.now?.() ?? Date.now();
    this.joinTokens.set(token, {
      token,
      sessionId,
      role,
      expiresAt: now + (this.o.joinTokenTtlMs ?? 15 * 60_000),
      mintedBy,
    });
    return token;
  }

  /**
   * Submit a turn from inside this process, through the same per-stream queue
   * the HTTP route uses.
   *
   * The host's own REPL must not call `loop.runTurn` directly once others can
   * join — two writers on one stream interleave turns on the same ledger.
   * Routing the local terminal through here makes the host just another
   * participant as far as scheduling is concerned.
   */
  submit(
    sessionId: string,
    principal: Principal,
    text: string,
    streamId = "main",
    images: ImageAttachment[] = [],
    opts: { internal?: boolean; initiator?: UserPrincipal; requestKey?: string; wake?: QueueWake;
      /** #1607: attachments already stored in THIS session's scope. */
      files?: FileRef[] } = {},
  ): { queued: boolean; position?: number; done: Promise<void> } {
    const meta = this.sessions.get(sessionId);
    if (!meta) throw new Error(`session ${sessionId} is not served`);
    const stream = meta.streams.get(streamId);
    if (!stream) throw new Error(`unknown stream ${streamId}`);
    if (!canQueueImages(stream, images)) throw new Error("Wait for the queued images to be delivered before attaching more.");
    // Only the in-process host can mark a machine input. HTTP routes never
    // pass it, and no input payload can set it.
    const internal = opts.internal === true;
    // Like `internal`, only the in-process host names who agent work is for.
    // An agent inbox delivers a keyed owner send with its key; machine inputs never carry one.
    // A Queue wake is always a machine input, so it is never keyed.
    // A wake's whole turn is machine work, unless the host says that it goes on answering a person (internal: false).
    const machine = opts.internal ?? !!opts.wake;
    const requestKey = !machine && opts.requestKey && REQUEST_KEY.test(opts.requestKey) ? opts.requestKey : undefined;
    const result = this.enqueue(sessionId, stream, streamId, principal, text, images, machine, opts.initiator, requestKey, opts.wake, opts.files);
    if (requestKey && result.item) result.item.durable = true;
    return result;
  }

  /** An agent's effort tool call, already authorized by the host. Changes are
   *  recorded as the owner's (changedBy), with `via` naming the agent that
   *  relayed a delegated owner request. */
  private authorizedEffort(sessionId: string, authority: Exclude<EffortAuthority, { refused: string }>, input: string): string {
    const meta = this.sessions.get(sessionId);
    const from = meta?.streams.get("main")?.loop;
    if (!meta || !from || !from.factoryAgent || from.agentName !== authority.actor) throw new Error("Effort is managed only from a registered agent session");
    const command = parseEffort(input);
    const target = command.target;
    if (!target || target === "main" || target === authority.actor || target === "orchestrator")
      throw new Error("Specify a worker with /effort @name");
    const via = authority.delegated ? { via: authority.actor } : {};
    if (target === "*") {
      if (!authority.wildcard)
        throw new Error("Only the root coordinator holding the effort grant can address @* and the Factory default");
      return this.applyFactoryEffort(this.owner, command, via);
    }
    if (authority.scope !== "all" && !authority.scope.includes(target))
      throw new Error("@" + target + " is not in @" + authority.actor + "'s reporting tree");
    // Factory agents only: a session that is not one is never read or written here.
    const matches = [...this.sessions.values()]
      .filter((s) => s.members.get(pkey(this.owner)) === "owner")
      .map((s) => s.streams.get("main")?.loop)
      .filter((candidate): candidate is AgentLoop => !!candidate?.factoryAgent && candidate.agentName === target);
    if (matches.length !== 1) throw new Error("Unknown or ambiguous worker @" + target);
    return "@" + target + " · " + matches[0]!.sessionEffort(this.owner, command, via);
  }

  /** "/effort @* [choice]": the Factory default plus every current agent. A
   *  choice applies to all of them; the reply lists any replaced values. */
  private factoryEffort(principal: Principal, streamId: string, from: AgentLoop, command: EffortCommand): string {
    if (streamId !== "main" || from.agentName !== "orchestrator" || pkey(principal) !== pkey(this.owner))
      throw new Error("The Factory effort default is managed from the orchestrator by the owner");
    return this.applyFactoryEffort(principal, command);
  }

  private applyFactoryEffort(principal: Principal, command: EffortCommand, via: { via?: string } = {}): string {
    const agents = this.o.agents;
    if (!agents?.effortDefault) throw new Error("This host has no Factory agents");
    const loops = [...this.sessions.values()]
      .filter((s) => s.members.get(pkey(principal)) === "owner")
      .map((s) => s.streams.get("main")?.loop)
      // Factory agents only (host wiring): a plain session keeps its own setting.
      .filter((l): l is AgentLoop => !!l && l.factoryAgent && l.agentName !== "main")
      .sort((a, b) => a.agentName.localeCompare(b.agentName));
    const lines: string[] = [];
    const label = (l: AgentLoop) => {
      const sel = l.effortSelection;
      return "@" + l.agentName + " · " + sel.value + (sel.source === "default" ? " (default)" : sel.source === "legacy" ? " (older setting, runs as xhigh)" : "");
    };
    if (command.value) {
      const clear = command.value === "default";
      agents.effortDefault(clear ? null : { shared: command.value as EffortChoice });
      // The owner's Factory-wide choice is the newest selection for every
      // current agent; a later per-agent choice replaces it in turn.
      if (!clear)
        for (const l of loops) {
          const r = l.adoptEffort(principal, command.value as EffortChoice, via);
          lines.push(label(l) + (r.changed ? " · from the next turn" : " · unchanged") +
            (r.replaced ? " · replaced " + JSON.stringify(r.replaced) : ""));
        }
    } else for (const l of loops) lines.push(label(l));
    const d = agents.effortDefault();
    return ["Factory default for agents: " + (d && isEffortChoice(d.shared) && Object.keys(d).length === 1 ? d.shared : "xhigh") +
      (command.value ? " · new workers start with it" : ""), ...lines].join("\n");
  }

  /** Owner route: one effort choice for a named agent, from its next turn.
   *  PATCH /agents/:name/effort {value}. Returns the agent's effort view. */
  setAgentEffort(name: string, value: unknown): { status: number; body: unknown } {
    if (!isEffortChoice(value)) return { status: 400, body: { error: "Choose high, xhigh, max or ultra", code: "invalid" } };
    const matches = [...this.sessions.values()]
      .filter((s) => s.members.get(pkey(this.owner)) === "owner")
      .map((s) => s.streams.get("main")?.loop)
      .filter((l): l is AgentLoop => !!l && l.agentName === name && name !== "main");
    if (matches.length !== 1) return { status: 404, body: { error: "Agent not found", code: "agent_not_found" } };
    matches[0]!.selectEffort(this.owner, value);
    return { status: 200, body: { effort: this.o.agents?.effortOf?.(name) ?? matches[0]!.effortSelection } };
  }

  /** A plain session's effort as GET/POST /session/:id/effort report it.
   *  A Factory agent's session never gets one: it uses GET /agents. */
  private sessionEffortView(loop: AgentLoop) {
    const sel = loop.effortSelection as SessionEffortSelection;
    return {
      scope: "session" as const,
      value: sel.value,
      source: sel.source,
      options: effortChoices.map((value) => ({ value, sends: effortSends[value] })),
      ...(sel.source === "legacy" && sel.current ? { current: sel.current } : {}),
      lastSent: loop.lastEffortSent,
    };
  }

  /** The Factory agent a session belongs to, from host wiring only: the
   *  agents' own session map, or a loop the host built as an agent's. */
  private effortAgent(sessionId: string, loop: AgentLoop): string | undefined {
    return this.o.agents?.agentOfSession?.(sessionId) ?? (loop.factoryAgent ? loop.agentName : undefined);
  }

  /** Named workers are resolved by the server, never by an arbitrary session ID. */
  effort(sessionId: string, principal: Principal, streamId: string, input: string): string {
    const meta = this.sessions.get(sessionId);
    if (!meta || principal.kind !== "user" || meta.members.get(pkey(principal)) !== "owner")
      throw new Error("Only the session owner can set effort");
    const command = parseEffort(input);
    let loop = meta.streams.get(streamId)?.loop;
    if (!loop) throw new Error("Unknown stream");
    if (command.target === "*") return this.factoryEffort(principal, streamId, loop, command);
    const name = command.target;
    if (name) {
      if (streamId !== "main") throw new Error("Switch to /main to target another worker");
      const stream = meta.streams.get(name);
      if (stream) loop = stream.loop;
      else {
        if (loop.agentName !== "orchestrator" || pkey(principal) !== pkey(this.owner))
          throw new Error("Named workers can only be managed from the orchestrator");
        const matches = [...this.sessions.values()]
          .filter((s) => s.members.get(pkey(principal)) === "owner")
          .map((s) => s.streams.get("main")?.loop)
          .filter((candidate) => candidate?.agentName === name && name !== "main" && name !== "orchestrator");
        if (matches.length !== 1) throw new Error("Unknown or ambiguous worker @" + name);
        loop = matches[0]!;
      }
    }
    return (name ? "@" + name + " · " : "") + loop.sessionEffort(principal, command);
  }

  /** The main stream's loop for a served session, if it has one. */
  loopFor(sessionId: string, streamId = "main"): AgentLoop | undefined {
    return this.sessions.get(sessionId)?.streams.get(streamId)?.loop;
  }

  /** Live fan-out: wire this as the ledger's onAppend. */
  broadcast = (evt: LedgerEvent): void => {
    // Machine inputs stay in the audit ledger, never on a human surface.
    if (evt.internal) return;
    const callId = (evt.payload as { callId?: unknown } | null)?.callId;
    if (this.o.agents?.eventFor && typeof callId === "string") {
      if (evt.kind === "tool.call") this.undecided.set(callId, evt);
      else if (evt.kind === "approval.requested" || evt.kind === "tool.result") this.callDecided(callId);
    }
    const subs = this.sockets.get(evt.sessionId);
    if (!subs) return;
    const plain = JSON.stringify({ type: "event", event: evt });
    // An addressed event (message.dropped) reaches only its member.
    for (const ws of subs) this.tellEvent(ws, evt, plain);
  };

  start(): { port: number; url: string } {
    const self = this;
    this.server = Bun.serve({
      port: this.o.port ?? 0,
      hostname: this.o.hostname ?? "127.0.0.1",
      fetch: (req, server) => self.route(req, server),
      websocket: {
        open(ws) {
          const { sessionId } = ws.data as { sessionId: string };
          let set = self.sockets.get(sessionId);
          if (!set) self.sockets.set(sessionId, (set = new Set()));
          set.add(ws);
          const { after } = ws.data as { after?: string };
          // Cursor catch-up: everything missed, then live.
          for (const evt of timelineProjection(self.o.ledger.events(sessionId), after)) self.tellEvent(ws, evt);
          ws.send(JSON.stringify({ type: "live" }));
          self.presence(sessionId, ws.data as Parameters<HarnessServer["presence"]>[1], 1);
        },
        message() {},
        close(ws) {
          const { sessionId } = ws.data as { sessionId: string };
          if (self.sockets.get(sessionId)?.delete(ws)) self.presence(sessionId, ws.data as Parameters<HarnessServer["presence"]>[1], -1);
        },
      },
    });
    const port = this.server.port ?? 0;
    if (this.attachments && !this.attachmentSweep) {
      this.sweepAttachments();
      this.attachmentSweep = setInterval(() => this.sweepAttachments(), ATTACHMENT_GC_MS);
      this.attachmentSweep.unref?.();
    }
    return { port, url: `http://${this.o.hostname ?? "127.0.0.1"}:${port}` };
  }

  /** Retention (30 days), dropped sends past the send window, and the whole
   *  scope of an archived session. A failed sweep is reported and retried on
   *  the next interval; it never stops the host. */
  sweepAttachments(): { removed: number } {
    try {
      return this.attachments?.gc({ retired: (scope) => this.o.ledger.isArchived(scope) }) ?? { removed: 0 };
    } catch (error) {
      console.error("loxomi: attachment cleanup failed: " + (error instanceof Error ? error.message : String(error)));
      return { removed: 0 };
    }
  }

  /** #1607: whether a send to this session may carry `files`. Plain sessions
   *  need the store; an agent session also needs its inbox to store them. */
  private filesAccepted(sessionId: string): boolean {
    if (!this.attachments) return false;
    return this.o.agents?.agentOfSession?.(sessionId) ? this.o.agents.filesFor?.(sessionId) === true : true;
  }

  private attachmentsCapability() {
    const l = this.attachments!.limits;
    // fileOnly (#2091): a send may be files with text "" here, in a plain chat and in an agent chat alike.
    // imageOnly (task 532): the same for images.
    return { files: true, fileOnly: true, imageOnly: true, maxFiles: l.maxFiles, maxFileBytes: l.maxFileBytes, maxTotalBytes: l.maxTotalBytes,
      images: { max: MAX_IMAGES, maxBytes: MAX_IMAGE_BYTES } };
  }

  private interruptAll() {
    if (this.stopping) return;
    this.stopping = true;
    this.o.onStopping?.();
    // Close admission and stop the persistent inbox before aborting a turn
    // can wake the next worker or publish another completion report.
    this.o.agents?.stop();
    for (const [sessionId, session] of this.sessions) {
      for (const [streamId, stream] of session.streams) {
        // Same array: the running loop holds a reference to it.
        // "stopped" here is a plain session's in-memory input. A durable inbox
        // job survives shutdown and runs after the restart, so it is not dropped.
        for (const item of stream.queue.splice(0)) if (!item.durable) this.dropInput(sessionId, session, streamId, item, "stopped");
        stream.loop.abort();
      }
    }
    for (const sockets of this.sockets.values()) {
      for (const ws of sockets) ws.send('{"type":"shutdown"}');
    }
  }

  /** Let cancellation finish and the stop response flush, even when a
   * provider ignores its signal. Native adapters force-close after 2.5s. */
  shutdown(): Promise<void> {
    if (this.shutdownTask) return this.shutdownTask;
    this.interruptAll();
    const idle = [...this.sessions.values()].flatMap(s => [...s.streams.values()].map(stream => stream.idle));
    this.shutdownTask = (async () => {
      const timeout = AbortSignal.timeout(3500);
      await Promise.race([
        Promise.all([Promise.allSettled(idle), Bun.sleep(80)]),
        new Promise<void>(done => timeout.addEventListener("abort", () => done(), { once: true })),
      ]);
      this.stop();
    })();
    return this.shutdownTask;
  }

  stop(): void {
    this.interruptAll();
    if (this.attachmentSweep) clearInterval(this.attachmentSweep);
    this.attachmentSweep = undefined;
    this.server?.stop(true);
    this.server = null;
  }

  // ----------------------------------------------------------------- routing

  /** Every answer of the host to a person goes through here. */
  private async route(req: Request, server: { upgrade: (req: Request, o: { data: unknown }) => boolean }): Promise<Response | undefined> {
    const who = this.authenticate(req);
    if (who) this.saw(pkey(who));
    const res = await this.answer(req, server);
    const clean = who && res && this.o.redactFor?.(pkey(who), new URL(req.url).pathname);
    if (!clean || !(res.headers.get("content-type") ?? "").includes("json")) return res;
    const { status, headers } = res;
    headers.delete("content-length");
    return new Response(clean(await res.text()), { status, headers });
  }
  private async answer(
    req: Request,
    server: { upgrade: (req: Request, o: { data: unknown }) => boolean; requestIP?: (req: Request) => { port: number } | null },
  ): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;
    const now = this.o.now?.() ?? Date.now();
    // Agents outside LM, with their own keys (task 884). It answers for itself, also while the host stops.
    if (this.o.outside && (path === "/mcp" || path.startsWith("/mcp/")))
      return this.o.outside(req, path, {
        person: req.headers.get("authorization")?.startsWith("Bearer ") ? this.authenticate(req) : null,
        owner: req.headers.get("authorization") === "Bearer " + this.ownerToken,
        port: server.requestIP?.(req)?.port, hostPort: this.server?.port ?? 0, stopping: this.stopping,
      });
    if (this.stopping) {
      if (path === "/agents" && req.headers.get("authorization") === "Bearer " + this.ownerToken)
        return this.o.agents?.control(req) ?? json(503, { error: "Host stopping" });
      return json(503, { error: "Host stopping" });
    }

    // Authenticated independently per agent. The owner token is never
    // provided to an event source.
    const hook = path.match(/^\/hooks\/([a-z0-9.-]+)$/);
    if (hook && this.o.agents) {
      try { return await this.o.agents.webhook(hook[1]!, req); }
      catch { return json(400, { error: "Invalid webhook request" }); }
    }
    if (path === "/agents" && this.o.agents) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken) {
        // A Factory teammate reads the narrowed agent list. Creating or configuring agents stays the owner's.
        const who = req.method === "GET" && req.headers.get("authorization")?.startsWith("Bearer ") ? this.authenticate(req) : null;
        const rows = who ? this.o.agents.memberAgents?.(who) : undefined;
        return rows ? json(200, rows) : json(403, { error: "Owner required" });
      }
      return this.o.agents.control(req);
    }
    const effortRoute = path.match(/^\/agents\/([^/]+)\/effort$/);
    if (effortRoute && this.o.agents) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken)
        return json(403, { error: "Owner required" });
      if (req.method !== "PATCH") return json(405, { error: "Method not allowed", code: "invalid" });
      const body = (await req.json().catch(() => null)) as { value?: unknown } | null;
      const r = this.setAgentEffort(decodeURIComponent(effortRoute[1]!), body?.value);
      return json(r.status, r.body);
    }
    // Starting or stopping a local service is the owner's alone: members,
    // agents and anyone without the owner bearer get 403.
    if (path === "/web" && this.o.web) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken)
        return json(403, { error: "Owner required" });
      return this.o.web(req);
    }
    if (path === "/factory" && this.o.factory) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken)
        return json(403, { error: "Owner required" });
      return this.o.factory(req);
    }
    // The machine's load is the owner's to see: members, agents and anyone without the owner bearer get 403.
    if (path === "/host/stats" && this.o.hostStats) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken)
        return json(403, { error: "Owner required" });
      if (req.method !== "GET") return json(405, { error: "Method not allowed" });
      return json(200, await this.o.hostStats());
    }
    if (path === "/agents/settings" && this.o.agents?.settingsRoute) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken)
        return json(403, { error: "Owner required" });
      return this.o.agents.settingsRoute(req);
    }
    const monitors = path.match(/^\/agents\/([^/]+)\/monitors(?:\/([^/]+))?$/);
    if (monitors && this.o.agents?.monitorRoute) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken)
        return json(403, { error: "Owner required" });
      try {
        return await this.o.agents.monitorRoute(decodeURIComponent(monitors[1]!),
          monitors[2] === undefined ? undefined : decodeURIComponent(monitors[2]), req);
      } catch {
        return json(400, { error: "Invalid monitor request" });
      }
    }
    if (path === "/monitors" && this.o.agents?.allMonitors) {
      if (req.headers.get("authorization") !== "Bearer " + this.ownerToken)
        return json(403, { error: "Owner required" });
      if (req.method !== "GET") return json(405, { error: "Method not allowed", code: "invalid" });
      return this.o.agents.allMonitors();
    }
    // Join is the one unauthenticated route: it EXCHANGES a join token for identity.
    const joinMatch = path.match(/^\/join\/([^/]+)$/);
    if (joinMatch && req.method === "POST") return this.handleJoin(joinMatch[1]!, req, now);

    // Auth is the other unauthenticated exchange, and only on a verifying
    // server: a per-user identity token becomes a session bearer. This is how
    // an org member reaches /sessions and POST /session with no invite —
    // membership in the org, not an invite link, is what admits them here.
    if (path === "/auth" && req.method === "POST") {
      if (!this.o.identity) return json(404, { error: "this server does not verify identity" });
      const body = (await req.json().catch(() => null)) as { identityToken?: string } | null;
      if (!body?.identityToken || typeof body.identityToken !== "string") {
        return json(400, { error: "identityToken required" });
      }
      const verified = await this.o.identity.verify(body.identityToken);
      if (!verified) return json(401, { error: "identity token not recognized" });
      const bearer = `sah_${randomBytes(24).toString("base64url")}`;
      this.tokens.set(bearer, verified.principal);
      this.o.grants?.save(bearer, verified.principal);
      return json(200, { token: bearer, principal: verified.principal, org: verified.org, orgRole: verified.role });
    }

    const principal = this.authenticate(req);
    if (!principal) return json(401, { error: "missing or unknown bearer token", code: "unauthenticated" });
    // Settings carry credentials, so only a header bearer is accepted here.
    if (this.o.factories && (path === "/factories" || path.startsWith("/factories/"))) {
      if (!req.headers.get("authorization")?.startsWith("Bearer "))
        return json(401, { error: "missing or unknown bearer token", code: "unauthenticated" });
      return this.o.factories(req, principal, path);
    }

    try {
      // Every session this principal can see — what a client needs to attach
      // to an existing conversation instead of only creating new ones.
      if (path === "/sessions" && req.method === "GET") {
        const waiting = this.waitingFor(principal);
        const mine = [...this.sessions.entries()]
          .filter(([id]) => this.roleIn(id, principal) !== null)
          .map(([id, meta]) => ({
            sessionId: id,
            role: this.roleIn(id, principal)!,
            members: meta.members.size,
            // The count people see: machine inputs and turns are not activity.
            events: this.o.ledger.events(id).filter((e) => !e.internal).length,
            running: meta.streams.get("main")?.running ?? false,
            streams: meta.streams.size - 1,
            // #2777: absent unless the running main turn waits on this caller.
            ...(waiting.has(id) ? { waiting: waiting.get(id)! } : {}),
          }))
          .sort((a, b) => (a.sessionId < b.sessionId ? 1 : -1));
        return json(200, { sessions: mine });
      }

      if (path === "/session" && req.method === "POST") {
        if (this.o.ownerTurnsOnly && pkey(principal) !== pkey(this.owner))
          return json(403, { error: "Subscription owner required" });
        const sessionId = this.o.ledger.createSession();
        this.registerSession(sessionId, new Map([[pkey(principal), "owner"]]));
        // The creator's membership goes on the ledger like everyone else's —
        // it is what lets a restarted server rebuild who belongs where.
        this.o.ledger.append(sessionId, {
          kind: "presence.joined",
          author: principal,
          payload: { role: "owner" },
        });
        this.o.onMemberAdded?.(sessionId, principal, "owner");
        return json(200, { sessionId });
      }

      const m = path.match(/^\/session\/([^/]+)(\/.*)?$/);
      if (m) {
        const sessionId = m[1]!;
        const rest = m[2] ?? "";
        const meta = this.sessions.get(sessionId);
        if (!meta) return json(404, { error: "unknown session" });
        const role = this.roleIn(sessionId, principal);
        const isOwner = pkey(principal) === pkey(this.owner);

        const deny = (action: SessionAction) =>
          json(403, { error: `role ${role ?? "none"} may not ${action}` });
        if (this.closedTo(sessionId, principal)) return json(403, { error: OWNERS_CHAT, code: "owner_chat" });

        const ended = req.method !== "GET" && rest !== "/stop" && role ? this.o.agents?.endedChat?.(sessionId) : undefined;
        if (ended) return json(409, { error: ended, code: "chat_ended" });

        if (rest === "/model" && (req.method === "GET" || req.method === "POST")) {
          if (role !== "owner" || pkey(principal) !== pkey(this.owner))
            return json(403, { error: "Only the owner can select the session model." });
          const stream = meta.streams.get(new URL(req.url).searchParams.get("stream") ?? "main");
          if (!stream) return json(404, { error: "Unknown stream" });
          let choice: string | undefined;
          if (req.method === "POST") {
            const body = await req.json().catch(() => null) as { choice?: unknown } | null;
            if (typeof body?.choice !== "string") return json(400, { error: "Expected a model name." });
            choice = body.choice;
          }
          try {
            const selected = stream.loop.sessionModel(principal, choice);
            // choices: every value this host accepts, with each model's real name and ID. auto: what Auto runs here.
            // An older host sends only `choice`.
            return json(200, { choice: selected, ...(stream.loop.modelOptions(principal) ?? {}) });
          } catch (error) {
            return json(400, { error: error instanceof Error ? error.message : "Cannot select model." });
          }
        }

        if (rest === "" && req.method === "GET") {
          if (!roleAllows(role, "view")) return deny("view");
          // Every bridge op reads this route first, so a failed branch read reports none and never fails it.
          const read = this.o.workspaceBranch;
          const branchOf = read && ((id: string, dir: string | undefined, loop: AgentLoop | undefined) => {
            try { return read(id, dir, loop?.workedDirs?.() ?? []); } catch { return null; }
          });
          const turns = !isOwner && role !== "owner" ? this.o.agents?.memberTurns?.(sessionId, principal) : undefined;
          return json(200, {
            sessionId,
            role,
            // The caller's own principal key, so a client tells its own messages from another person's.
            you: pkey(principal),
            members: [...meta.members.entries()].map(([k, r]) => ({ principal: k, role: r })),
            // Who has this chat open now (live sockets).
            present: this.presentIn(sessionId),
            ...(turns ? { turns } : {}),
            // #139: the main chat's branch. A stream without its own worktree shares the session's.
            ...(branchOf ? { branch: branchOf(sessionId, undefined, meta.streams.get("main")?.loop) } : {}),
            streams: [...meta.streams.entries()]
              .filter(([id]) => id !== "main")
              .map(([id, s]) => ({
                streamId: id,
                startedBy: s.startedBy ?? null,
                task: s.task ?? null,
                running: s.running,
                queued: s.queue.length,
                ...(branchOf ? { branch: branchOf(sessionId, s.workspaceDir, s.loop) } : {}),
              })),
            // #1607: declared by the host; absent on an older host or where files can't be stored.
            // A teammate's messages are text only, so they are never offered attachments.
            ...(this.filesAccepted(sessionId) && (isOwner || role === "owner") ? { attachments: this.attachmentsCapability() } : {}),
          });
        }

        if (rest === "/events" && req.method === "GET") {
          if (!roleAllows(role, "view")) return deny("view");
          const after = url.searchParams.get("after") ?? undefined;
          const ok = server.upgrade(req, { data: { sessionId, principal: `${principal.kind}:${principal.id}`, name: pname(principal), role, author: principal,
            ...(after ? { after } : {}) } });
          // On a successful upgrade Bun requires returning undefined —
          // any Response here would clobber the upgraded socket.
          return ok ? undefined : json(400, { error: "expected websocket" });
        }

        // One image of a message in this chat (task 532), for whoever may read the chat. Files stay unreadable here.
        const imageMatch = rest.match(/^\/image\/([^/]+)$/);
        if (imageMatch && req.method === "GET") {
          if (!roleAllows(role, "view")) return deny("view");
          const image = this.attachments?.image(sessionId, imageMatch[1]!);
          if (image === "expired") return json(410, { code: "image_expired", error: "This image is no longer kept." });
          return image ? json(200, image) : json(404, { code: "image_not_found", error: "No such image in this chat." });
        }

        // The caller's own keyed inputs still waiting in a stream's queue,
        // for a reloaded composer. Never another member's, an agent's or an
        // internal input.
        const nowMatch = req.method === "POST" ? rest.match(/^\/queue\/([^/]+)\/send$/) : null;
        if (nowMatch) {
          if (!roleAllows(role, "chat")) return deny("chat");
          const key = nowMatch[1]!, sent = REQUEST_KEY.test(key) && this.o.agents?.keyedInputs?.sendNow?.(sessionId, principal, key);
          return sent ? json(202, { accepted: true, requestKey: key }) : json(404, { code: "not_queued", error: "No waiting input of yours has that requestKey." });
        }
        const removeMatch = rest.match(/^\/queue\/([^/]+)$/);
        if ((rest === "/queue" && req.method === "GET") || (removeMatch && req.method === "DELETE")) {
          if (!roleAllows(role, "view")) return deny("view");
          const streamId = url.searchParams.get("stream") ?? "main";
          const stream = meta.streams.get(streamId);
          if (!stream) return json(404, { error: "Unknown stream" });
          const me = pkey(principal);
          const mine = (item: QueuedInput) => !!item.requestKey && !item.internal && pkey(item.principal) === me;
          const inbox = streamId === "main" ? this.o.agents?.keyedInputs : undefined;
          if (!removeMatch) {
            const iso = (ms: number) => new Date(ms).toISOString();
            const view = (item: Omit<Partial<KeyedInputRow>, "position"> & { text: string }, position: number | null) => ({
              requestKey: item.requestKey,
              text: item.text,
              // An awaiting row carries image metadata only (no data).
              ...(item.images?.length ? { images: item.images.map(image => ({
                mediaType: image.mediaType, size: "data" in image ? imageSize(image) : image.size,
              })) } : {}),
              ...(item.imagesUnknown === true ? { imagesUnknown: true as const } : {}),
              // Metadata only: never bytes, never a path.
              ...(item.files?.length ? { files: item.files.map(fileMeta) } : {}),
              position,
              queuedAt: iso(item.queuedAt ?? now),
              ...(item.state === "awaiting_attachment" ? { state: item.state } : {}),
              ...(typeof item.expiresAt === "number" && Number.isFinite(item.expiresAt) ? { expiresAt: iso(item.expiresAt) } : {}),
              ...(typeof item.task === "number" ? { task: item.task } : {}),
              ...(item.waits ? { waits: { ...item.waits, since: iso(item.waits.since) } } : {}),
              streamId,
            });
            // An agent session's owner sends wait in its durable inbox.
            const held = inbox?.list(sessionId, principal) ?? [];
            return json(200, {
              inputs: [
                ...held.filter(item => REQUEST_KEY.test(item.requestKey)).map(item => view(item, item.position)),
                ...stream.queue.flatMap((item, i) => mine(item) ? [view(item, i + 1)] : []),
              ],
            });
          }
          const key = removeMatch[1]!;
          const i = REQUEST_KEY.test(key) ? stream.queue.findIndex(item => mine(item) && item.requestKey === key) : -1;
          if (i >= 0) {
            const [item] = stream.queue.splice(i, 1);
            this.dropInput(sessionId, meta, streamId, item!, "removed");
            return json(200, { removed: true, requestKey: key, streamId });
          }
          const taken = inbox && REQUEST_KEY.test(key) ? inbox.remove(sessionId, principal, key) : false;
          if (taken === "delivering") return json(409, { code: "delivering", error: "It's being delivered to the running turn now." });
          if (taken) {
            this.dropInput(sessionId, meta, streamId, { principal, text: "", requestKey: key }, "removed");
            return json(200, { removed: true, requestKey: key, streamId });
          }
          return json(404, { code: "not_queued", error: "No queued input of yours has that requestKey." });
        }

        // A teammate may post in a Factory agent chat (the agent host runs it on their own account) and do nothing else here.
        if (this.o.ownerTurnsOnly && req.method === "POST" && !isOwner &&
            !(rest === "/message" && role === "driver" && !meta.members.has(pkey(principal)) && !!this.o.agents?.agentOfSession?.(sessionId)))
          return json(403, { error: "Subscription owner required for this action" });

        if ((rest === "/message" || rest === "/images") && req.method === "POST") {
          if (!roleAllows(role, "chat")) return deny("chat");
          return this.handleMessage(sessionId, meta.streams.get("main")!, "main", principal, req, rest === "/images");
        }

        if (rest === "/effort" && (req.method === "GET" || req.method === "POST")) {
          if (role !== "owner") return json(403, { error: "Only the session owner can change effort" });
          // A plain session's one choice (#727). A Factory agent's session is
          // read and set through /agents only; nothing here writes to an agent.
          const refuseAgent = (agent: string) => json(409, {
            error: "This session belongs to Factory agent @" + agent + "; its effort is set on the agent", code: "agent_session", agent });
          if (req.method === "GET") {
            const stream = meta.streams.get(url.searchParams.get("stream") ?? "main");
            if (!stream) return json(404, { error: "Unknown stream" });
            const agent = this.effortAgent(sessionId, stream.loop);
            return agent ? refuseAgent(agent) : json(200, { effort: this.sessionEffortView(stream.loop) });
          }
          const body = await req.json().catch(() => null) as { args?: unknown; streamId?: unknown; value?: unknown } | null;
          if (body && typeof body === "object" && body.args === undefined && "value" in body) {
            if (typeof body.streamId !== "string") return json(400, { error: "Expected a stream ID", code: "invalid" });
            const stream = meta.streams.get(body.streamId);
            if (!stream) return json(404, { error: "Unknown stream" });
            const agent = this.effortAgent(sessionId, stream.loop);
            if (agent) return refuseAgent(agent);
            if (!isEffortChoice(body.value)) return json(400, { error: "Choose high, xhigh, max or ultra", code: "invalid" });
            try { stream.loop.selectEffort(principal, body.value); }
            catch (error) { return json(403, { error: error instanceof Error ? error.message : "Effort changes require an owner" }); }
            return json(200, { effort: this.sessionEffortView(stream.loop) });
          }
          if (!body || typeof body.args !== "string" || typeof body.streamId !== "string")
            return json(400, { error: "Expected an effort command and stream ID" });
          try {
            const message = this.effort(sessionId, principal, body.streamId, body.args);
            // CLI and attach: the reply, plus the view when it is this plain session's own setting.
            const loop = meta.streams.get(body.streamId)?.loop;
            const own = loop && !this.effortAgent(sessionId, loop) && !parseEffort(body.args).target ? loop : undefined;
            return json(200, { message, ...(own ? { effort: this.sessionEffortView(own) } : {}) });
          } catch (error) {
            return json(400, { error: error instanceof Error ? error.message : "Invalid effort command" });
          }
        }

        if ((rest === "/stop" || rest === "/steer") && req.method === "POST") {
          const action = rest === "/stop" ? "stop" : "steer";
          if (!roleAllows(role, action)) return deny(action);
          const streamId = url.searchParams.get("stream") ?? "main";
          const stream = meta.streams.get(streamId);
          if (!stream) return json(404, { error: "Unknown stream" });
          if (action === "stop") {
            const interrupted = stream.loop.abort();
            if (interrupted && streamId === "main") this.o.agents?.turnStopped?.(sessionId);
            return json(200, { interrupted, streamId });
          }
          const body = await req.json().catch(() => null) as { text?: unknown } | null;
          if (typeof body?.text !== "string" || !body.text.trim()) return json(400, { error: "text required" });
          const taken = streamId === "main" ? this.o.agents?.steer?.(sessionId, principal, body.text) : undefined;
          if (!(taken ?? stream.loop.trySteer(principal, body.text)))
            return json(409, { error: "No active turn you can steer in this stream." });
          return json(202, { steered: true, streamId });
        }

        // Start a parallel stream: fork the conversation at the current leaf,
        // give it an isolated workspace (git worktree at the CLI layer), and
        // tell the main conversation WHO branched and on WHAT.
        if (rest === "/branch" && req.method === "POST") {
          if (!roleAllows(role, "chat")) return deny("chat");
          const { task } = (await req.json()) as { task?: string };
          if (typeof task !== "string" || task.length === 0) return json(400, { error: "task required" });
          return this.handleBranch(sessionId, meta, principal, task);
        }

        const sm = rest.match(/^\/stream\/([^/]+)\/(message|images|merge)$/);
        if (sm && req.method === "POST") {
          if (!roleAllows(role, "chat")) return deny("chat");
          const streamId = sm[1]!;
          if (streamId === "main") return json(400, { error: "main is not a parallel stream" });
          const stream = meta.streams.get(streamId);
          if (!stream) return json(404, { error: "unknown stream" });
          if (sm[2] !== "merge") {
            return this.handleMessage(sessionId, stream, streamId, principal, req, sm[2] === "images");
          }
          return this.handleMerge(sessionId, meta, streamId, stream, principal);
        }

        if (rest === "/invite" && req.method === "POST") {
          if (!roleAllows(role, "invite")) return deny("invite");
          if (this.o.agents?.ownersChat?.(sessionId)) return json(409, { error: OWNERS_CHAT, code: "owner_chat" });
          const body = (await req.json().catch(() => ({}))) as { role?: SessionRole };
          const inviteRole: SessionRole = this.o.ownerTurnsOnly || body.role === "viewer" ? "viewer" : "driver";
          if (inviteRole === ("owner" as SessionRole)) return json(400, { error: "cannot invite owners" });
          const token = `join_${randomBytes(18).toString("base64url")}`;
          this.joinTokens.set(token, {
            token,
            sessionId,
            role: inviteRole,
            expiresAt: now + (this.o.joinTokenTtlMs ?? 15 * 60_000),
            mintedBy: principal,
          });
          return json(200, { token, joinPath: `/join/${token}`, role: inviteRole });
        }
      }

      if (path === "/approvals/pending" && req.method === "GET") {
        const factory = url.searchParams.get("factory");
        if (url.searchParams.get("scope") === "factory" || factory !== null) {
          // The owner's cross-worker view: live requests from this Factory's
          // agents only. A request with no waiting turn cannot be delivered.
          if (pkey(principal) !== pkey(this.owner))
            return json(403, { error: "Only the owner can list this Factory's approvals", code: "forbidden" });
          if (factory !== null && factory !== this.o.factoryId)
            return json(404, { error: "Factory not found", code: "factory_not_found" });
          const approvals = this.liveApprovals(principal).flatMap((a) => {
            const worker = this.workerOf(a.sessionId);
            // A native CLI action carries the host-built preview: what will run, in full.
            const preview = nativePreview(a);
            return worker ? [{
              id: a.id, sessionId: a.sessionId, worker, capability: a.capability, requester: pkey(a.requester),
              tool: a.toolCall.tool, ...(a.toolCall.intent !== undefined ? { intent: a.toolCall.intent } : {}),
              confirmation: a.confirmation === true, requestedAt: this.approvalSince.get(a.id) ?? this.o.agents?.approvalFiledAt?.(a.id) ?? null,
              details: approvalDetails(a.toolCall.input, preview),
              ...(preview !== undefined ? { preview: maskSecrets(preview) } : {}),
            }] : [];
          });
          return json(200, { version: 1, factory: this.o.factoryId ?? null, approvals });
        }
        return json(200, {
          approvals: this.o.broker.pendingFor(principal).map((a) => ({
            id: a.id,
            sessionId: a.sessionId,
            capability: a.capability,
            requester: pkey(a.requester),
            tool: a.toolCall.tool,
            // The why: an owner deciding from another client deserves the same
            // context the live event line shows.
            ...(a.toolCall.intent !== undefined ? { intent: a.toolCall.intent } : {}),
          })),
        });
      }

      if (path === "/questions/pending" && req.method === "GET") {
        const sessionId = url.searchParams.get("session") ?? "";
        if (!this.sessions.has(sessionId) || this.roleIn(sessionId, principal) === null) return json(403, { error: "not a member" });
        return json(200, { questions: this.pendingQuestions(sessionId, principal) });
      }

      const qm = path.match(/^\/questions\/([^/]+)\/answer$/);
      if (qm && req.method === "POST") {
        const { answer } = (await req.json()) as { answer?: string };
        if (typeof answer !== "string" || answer.length === 0) return json(400, { error: "answer required" });
        const q = this.questions.get(qm[1]!);
        if (!q) return json(404, { error: "unknown or already-answered question" });
        const meta = this.sessions.get(q.sessionId);
        // Chat rights are what it takes to speak for the session; the
        // addressee is a hint about who should answer, not a lock, because
        // they may be away and the turn is blocked meanwhile.
        const role = meta ? this.roleIn(q.sessionId, principal) : null;
        if (!meta || !roleAllows(role, "chat")) {
          return json(403, { error: "not allowed to answer in this session" });
        }
        // A Factory teammate never speaks inside someone else's turn: only their own turn's question, or one asked of them.
        if (!meta.members.has(pkey(principal)) && q.of !== principal.id && q.initiator !== principal.id)
          return json(403, { error: "This question is for the person whose turn asked it.", code: "forbidden" });
        this.answerQuestion(qm[1]!, principal, answer);
        return json(200, { answered: true });
      }

      const am = path.match(/^\/approvals\/([^/]+)\/resolve$/);
      if (am && req.method === "POST") {
        const approvalId = am[1]!;
        const body = (await req.json().catch(() => null)) as {
          resolution?: unknown; scope?: "once" | "session" | "standing";
          /** Optional checks a view sends so it acts on exactly the request it showed. */
          sessionId?: unknown; factory?: unknown; requireLive?: unknown;
        } | null;
        if (body?.resolution !== "approved" && body?.resolution !== "denied")
          return json(400, { error: "resolution must be approved or denied", code: "invalid" });
        const approval = this.o.broker.getApproval(approvalId);
        if (!approval) return json(404, { error: "unknown approval", code: "unknown" });
        // State is reported only to the approval's owner; anyone else gets the broker's own answer.
        if (pkey(approval.owner) === pkey(principal)) {
          if (body.sessionId !== undefined && body.sessionId !== approval.sessionId)
            return json(409, { error: "approval belongs to another session", code: "mismatch" });
          if (body.factory !== undefined && (body.factory !== this.o.factoryId || !this.workerOf(approval.sessionId)))
            return json(404, { error: "Factory not found", code: "factory_not_found" });
          if (approval.resolution) return json(409, { error: "already decided", code: "already_resolved", resolution: approval.resolution });
          if (body.requireLive === true && !this.liveApproval(approvalId))
            return json(409, { error: "no turn is waiting on this approval any more", code: "stale" });
          // A live-only decision from a list is for this one call.
          if (body.requireLive === true && (body.scope ?? "once") !== "once")
            return json(400, { error: "this decision applies once", code: "invalid" });
        }
        try {
          this.resolveApproval(approvalId, principal, body.resolution, body.scope ?? "once");
          return json(200, { resolved: body.resolution });
        } catch (e) {
          const msg = String(e);
          if (msg.includes("cannot resolve")) return json(403, { error: msg, code: "forbidden" });
          if (msg.includes("already resolved")) return json(409, { error: "already decided", code: "already_resolved" });
          return json(400, { error: msg, code: "invalid" });
        }
      }

      return json(404, { error: "not found" });
    } catch (e) {
      return json(500, { error: String(e) });
    }
  }

  /** Durable-enough for one process: the pending approval itself lives in the
   *  broker + ledger; this is only the wake-up channel for in-flight calls. */
  awaitApproval = (approvalId: string, signal?: AbortSignal, streamId?: string): Promise<ApprovalDecision> =>
    new Promise((resolve) => {
      if (signal?.aborted) return;
      const cleanup = () => {
        this.approvalWaiters.delete(approvalId);
        this.approvalSince.delete(approvalId);
        this.approvalStream.delete(approvalId);
      };
      signal?.addEventListener("abort", cleanup, { once: true });
      this.approvalSince.set(approvalId, Date.now());
      // Unbound callers leave no stream, so their wait never counts as main's.
      if (streamId !== undefined) this.approvalStream.set(approvalId, streamId);
      this.approvalWaiters.set(approvalId, (decision) => {
        signal?.removeEventListener("abort", cleanup);
        resolve(decision);
      });
    });

  /** A pending approval whose answer still counts: a tool call waits for it,
   *  or its job's call went on and can be made again. Any other broker record
   *  left by a previous process is stale. */
  liveApproval(approvalId: string): ApprovalRequest | undefined {
    const approval = this.o.broker.getApproval(approvalId);
    return approval && !approval.resolution && this.counts(approval) ? approval : undefined;
  }
  private counts(a: ApprovalRequest): boolean {
    return this.approvalWaiters.has(a.id) || (a.parked === true && this.sessions.has(a.sessionId));
  }
  /** Whether a tool call waits for this answer right now. */
  approvalHeld(approvalId: string): boolean {
    return this.approvalWaiters.has(approvalId);
  }
  /** The broker's record, whatever its state. */
  approvalRecord(approvalId: string): ApprovalRequest | undefined {
    return this.o.broker.getApproval(approvalId);
  }
  /** Whether the call behind an open approval went on without the answer. */
  parkApproval(approvalId: string, parked: boolean): void {
    this.o.broker.park(approvalId, parked);
  }
  /** Close an approval that can no longer have any effect. A call that still waits for it ends. */
  closeApproval(approvalId: string, by: Principal & { kind: "system" }): void {
    this.o.broker.close(approvalId, by);
    this.wakeWaiter(approvalId, { resolution: "denied", resolvedBy: by });
  }
  private wakeWaiter(approvalId: string, decision: ApprovalDecision): void {
    const waiter = this.approvalWaiters.get(approvalId);
    if (!waiter) return;
    this.approvalWaiters.delete(approvalId);
    this.approvalSince.delete(approvalId);
    this.approvalStream.delete(approvalId);
    waiter(decision);
  }

  /** The Factory worker a session belongs to; undefined for a plain owner chat. */
  private workerOf(sessionId: string): string | undefined {
    const name = this.sessions.get(sessionId)?.streams.get("main")?.loop.agentName;
    return name && name !== "main" ? name : undefined;
  }

  /** Every live pending approval owned by this principal. */
  liveApprovals(owner: Principal): ApprovalRequest[] {
    return this.o.broker.pendingFor(owner).filter(a => this.counts(a));
  }

  /**
   * #2777: the sessions whose running main turn is blocked on something THIS
   * caller can act on, for the /sessions rows. One approvals read and one pass
   * over the questions for the whole list. Only a person's chat counts: a
   * worker's state is on /agents. Questions carry their stream; an approval's
   * stream is the one its waiter was bound to (#2807). An approval with no
   * known stream is left out, so the row reads as working.
   */
  private waitingFor(principal: Principal): Map<string, "approval" | "answer"> {
    const waiting = new Map<string, "approval" | "answer">();
    const mainTurn = (sessionId: string) => {
      const meta = this.sessions.get(sessionId);
      return meta?.streams.get("main")?.running && !this.workerOf(sessionId) ? meta : undefined;
    };
    for (const q of this.questions.values()) {
      // Anyone with chat rights may answer; one addressed to someone else is theirs.
      if (q.streamId !== "main" || (q.of !== undefined && q.of !== principal.id)) continue;
      const meta = mainTurn(q.sessionId);
      if (meta && roleAllows(this.roleIn(q.sessionId, principal), "chat")) waiting.set(q.sessionId, "answer");
    }
    // Only the approval's owner can decide it; approval wins over a question.
    for (const a of this.liveApprovals(principal)) {
      if (this.approvalStream.get(a.id) === "main" && mainTurn(a.sessionId)) waiting.set(a.sessionId, "approval");
    }
    return waiting;
  }

  /**
   * Resolve an approval and wake the in-flight tool call awaiting it. The
   * one path every client uses: the HTTP route for attached guests, and the
   * host's terminal directly — a host who resolves on the broker alone would
   * leave the waiter parked and the turn hung forever.
   */
  resolveApproval(
    approvalId: string,
    resolver: Principal,
    resolution: "approved" | "denied",
    scope: "once" | "session" | "standing" = "once",
  ): void {
    // Authorization lives in the broker: owner-only, structurally.
    this.o.broker.resolve(approvalId, resolver, resolution, scope);
    // The job's card first. If that fails, the host's next tick reads the broker's record.
    try { this.o.agents?.approvalResolved?.(approvalId); } catch { console.error("An approval's card was not updated. Retrying on the next tick."); }
    this.wakeWaiter(approvalId, { resolution, resolvedBy: resolver });
  }

  /**
   * Park a question on the session and wait. The ledger records it so every
   * client sees who was asked, not just the person being asked.
   */
  askQuestion = (
    sessionId: string,
    req: { question: string; of?: string; options?: string[] },
    signal?: AbortSignal,
    streamId = "main",
  ): Promise<{ answer: string; from: Principal }> =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = `q_${randomBytes(9).toString("base64url")}`;
      const ledger = this.sessions.get(sessionId)?.streams.get(streamId)?.cursor ?? this.o.ledger;
      const cancel = () => {
        if (!this.questions.delete(id)) return;
        ledger.append(sessionId, { kind: "question.cancelled", author: { kind: "system", id: "loxomi" }, payload: { id } });
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const initiator = this.sessions.get(sessionId)?.streams.get(streamId)?.loop.currentInitiator?.()?.id;
      this.questions.set(id, { sessionId, streamId, ...req, ...(initiator ? { initiator } : {}), resolve: answer => {
        signal?.removeEventListener("abort", cancel);
        resolve(answer);
      } });
      ledger.append(sessionId, {
        kind: "question.asked",
        author: { kind: "agent", id: "main" },
        payload: { id, question: req.question, ...(req.of ? { of: req.of } : {}), ...(req.options ? { options: req.options } : {}) },
      });
    });

  /** Questions this principal could answer: theirs first, then unaddressed. */
  pendingQuestions(sessionId: string, principal: Principal): Array<{ id: string; streamId?: string; question: string; of?: string; options?: string[] }> {
    // A Factory teammate is offered only what they may answer: a question of their own turn's, or one asked of them.
    const stored = this.sessions.get(sessionId)?.members.has(pkey(principal));
    return [...this.questions.entries()]
      .filter(([, q]) => q.sessionId === sessionId && (stored || q.of === principal.id || q.initiator === principal.id))
      .map(([id, q]) => ({ id, ...(q.streamId !== "main" ? { streamId: q.streamId } : {}), question: q.question, ...(q.of ? { of: q.of } : {}), ...(q.options ? { options: q.options } : {}) }))
      .sort((a, b) => Number(b.of === principal.id) - Number(a.of === principal.id));
  }

  /** Answer a pending question. Records who actually replied. */
  answerQuestion(id: string, principal: Principal, answer: string): boolean {
    const q = this.questions.get(id);
    if (!q) return false;
    this.questions.delete(id);
    const ledger = this.sessions.get(q.sessionId)?.streams.get(q.streamId)?.cursor ?? this.o.ledger;
    ledger.append(q.sessionId, {
      kind: "question.answered",
      author: principal,
      payload: { id, answer, askedOf: q.of ?? null },
    });
    q.resolve({ answer, from: principal });
    return true;
  }

  private authenticate(req: Request): Principal | null {
    const auth = req.headers.get("authorization");
    if (auth?.startsWith("Bearer ")) return this.holder(auth.slice(7));
    // Browser WebSocket cannot set Authorization headers; WS upgrades pass the
    // bearer as ?token=. (A short-lived ticket exchange hardens this later —
    // the token never leaves the local server either way.)
    const qp = new URL(req.url).searchParams.get("token");
    if (qp) return this.holder(qp);
    return null;
  }

  /** Who holds this bearer: one issued since the host started, else a member's from before a restart. */
  private holder(bearer: string): Principal | null {
    let who = this.tokens.get(bearer);
    if (!who && this.o.grants && /^sah_[A-Za-z0-9_-]{32}$/.test(bearer)) {
      who = this.o.grants.find(bearer) ?? undefined;
      // Never the owner: their bearer is minted per host start and only that one works.
      if (who && pkey(who) === pkey(this.owner)) return null;
      if (who) this.tokens.set(bearer, who);
    }
    if (who && bearer !== this.ownerToken) this.o.grants?.used(bearer);
    return who ?? null;
  }

  private handleJoin(token: string, req: Request, now: number): Promise<Response> | Response {
    const jt = this.joinTokens.get(token);
    if (!jt) return json(404, { error: "unknown join token" });
    if (jt.expiresAt <= now) {
      this.joinTokens.delete(token);
      return json(410, { error: "join token expired" });
    }
    return req.json().then(async (body) => {
      const { name, identityToken } = body as { name?: string; identityToken?: string };
      let principal: Principal;
      if (this.o.identity) {
        // Verified mode: the principal IS whoever the identity plane says the
        // token belongs to. A typed name is ignored entirely.
        if (!identityToken || typeof identityToken !== "string") {
          return json(401, { error: "this server verifies identity: identityToken required to join" });
        }
        const verified = await this.o.identity.verify(identityToken);
        if (!verified) return json(401, { error: "identity token not recognized" });
        principal = verified.principal;
      } else {
        if (!name || typeof name !== "string") return json(400, { error: "name required" });
        principal = { kind: "user", id: name };
      }
      const meta = this.sessions.get(jt.sessionId);
      if (!meta) return json(404, { error: "session gone" });
      // Owners are never invited (invites mint driver/viewer roles only), so a
      // join that RESOLVES to the owner is a claim on the owner's identity —
      // refuse it rather than hand the claimant the owner's membership.
      if (meta.members.get(pkey(principal)) === "owner") {
        return json(403, { error: "the session owner cannot join via an invite" });
      }
      if (meta.members.has(pkey(principal)) === false) {
        meta.members.set(pkey(principal), jt.role);
        this.o.onMemberAdded?.(jt.sessionId, principal, jt.role);
      }
      const bearer = `sah_${randomBytes(24).toString("base64url")}`;
      this.tokens.set(bearer, principal);
      this.o.ledger.append(jt.sessionId, {
        kind: "presence.joined",
        author: principal,
        payload: { role: jt.role },
      });
      return json(200, { token: bearer, sessionId: jt.sessionId, role: jt.role, principal });
    });
  }

  /** The live user roster of a session — wired as each loop's memory.roster. */
  private rosterFor(sessionId: string): () => Principal[] {
    return () =>
      [...(this.sessions.get(sessionId)?.members.keys() ?? [])]
        .map((k) => {
          const sep = k.indexOf(":");
          return { kind: k.slice(0, sep), id: k.slice(sep + 1) } as Principal;
        })
        .filter((p) => p.kind === "user");
  }

  /** Single-writer turn execution PER STREAM, with an attributed, honest queue.
   *  Different streams run concurrently; within one stream turns serialize. */
  private async handleMessage(
    sessionId: string,
    stream: Stream,
    streamId: string,
    principal: Principal,
    req: Request,
    withImages: boolean,
  ): Promise<Response> {
    const body = await req.json().catch(() => null) as { text?: unknown; images?: unknown; files?: unknown; steer?: unknown; requestKey?: unknown } | null;
    const requestKey = body?.requestKey;
    if (requestKey !== undefined && (typeof requestKey !== "string" || !REQUEST_KEY.test(requestKey)))
      return json(400, { code: "invalid", error: "requestKey must be 1-128 characters from A-Z, a-z, 0-9, _ and -." });
    const hasFiles = body?.files !== undefined;
    // A send of only files (#1607) or only images (task 532) has text "". Anything else still needs text.
    const some = (list: unknown) => Array.isArray(list) && list.length > 0;
    if (typeof body?.text !== "string" || (!body.text.length && !(hasFiles && some(body.files)) && !(withImages && some(body.images))))
      return json(400, { error: "text required" });
    let images: ImageAttachment[] = [];
    if (withImages) {
      try {
        images = parseImages(body.images);
        if (!images.length) return json(400, { error: "image data required" });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : "Invalid images" });
      }
    }
    // Files: parsed and limit-checked here; stored only once the send is accepted.
    let files: FileAttachment[] = [];
    // A Factory teammate's message is text only: their own account runs it, and nothing they send is stored here.
    const teammate = this.o.ownerTurnsOnly === true && pkey(principal) !== pkey(this.owner);
    if (teammate && (hasFiles || withImages))
      return json(403, { code: "members_text_only", error: "Teammates can send text messages here. Attachments are the owner's." });
    if (hasFiles) {
      if (!this.filesAccepted(sessionId))
        return json(400, { code: "files_unsupported", error: "This chat can't take file attachments on this host." });
      try {
        files = parseFiles(body.files, { imageBytes: imageBytes(images), limits: this.attachments!.limits });
      } catch (error) {
        if (error instanceof FileError) return json(error.status, error.body());
        throw error;
      }
      if (!files.length && !images.length && !body.text.length) return json(400, { error: "text required" });
    }
    const meta = this.sessions.get(sessionId)!;
    let send: { key: string; digest: string } | undefined;
    if (requestKey !== undefined) {
      // A retry of a send this principal already made on this stream answers
      // from the record: the original ack, or why it can no longer run.
      send = { key: this.sendKey(streamId, principal, requestKey), digest: sendDigest(body.text, images, files) };
      const prior = this.findSend(meta, send.key);
      if (prior?.state === "dropped")
        return json(409, { code: "request_dropped", reason: prior.reason, requestKey, streamId, error: "This input was not delivered." });
      if (prior && prior.digest !== send.digest)
        return json(409, { code: "request_key_conflict", requestKey, streamId, error: "requestKey was already used for a different message." });
      if (prior) return json(prior.status, prior.ack);
    }
    if (withImages && !canQueueImages(stream, images))
      return json(429, { error: "Wait for the current images to be delivered before attaching more." });
    if (streamId === "main" && this.o.agents) {
      const keyed = this.o.agents.keyedInputs;
      if (send && requestKey !== undefined && keyed) {
        // The ack cache is gone after a restart, but the inbox job is not:
        // a retry of a still-pending input must never create a second one.
        const pending = keyed.find(sessionId, principal, requestKey);
        if (pending && pending.digest !== send.digest)
          return json(409, { code: "request_key_conflict", requestKey, streamId, error: "requestKey was already used for a different message." });
        if (pending) {
          const ack = { queued: true, position: pending.position, streamId, requestKey, pickup: "keyed" };
          this.rememberSend(meta, send.key, { streamId, digest: send.digest, status: 202, ack, at: this.clock(), state: "pending" });
          return json(202, ack);
        }
      }
      // An agent inbox that takes files stores them itself, only for a send it accepts as new.
      const response = this.o.agents.ownerMessage(sessionId, principal, body.text, images,
        send && requestKey !== undefined ? { requestKey, digest: send.digest } : undefined, ...(files.length ? [files] : []));
      if (response) return send && requestKey !== undefined ? this.keyedAgentAck(meta, streamId, requestKey, send, response, !!keyed) : response;
    }
    // Never on the owner's accounts: a teammate's message reaches only an agent chat's own inbox.
    if (teammate) return json(403, { error: "Subscription owner required for this action" });
    // CLI follow-ups choose steering atomically here. A stale client-side
    // busy flag must never strand input after the turn has already finished.
    // Steering stays text-only: images and files always queue.
    if (body.steer === true && !images.length && !files.length) {
      const record: SendRecord | undefined = send
        ? this.rememberSend(meta, send.key, { streamId, digest: send.digest, status: 202, ack: {}, at: this.clock(), state: "pending" })
        : undefined;
      if (this.steerKeyed(sessionId, meta, stream, streamId, principal, body.text, requestKey as string | undefined)) {
        const ack = { steered: true, streamId, ...(requestKey !== undefined ? { requestKey, pickup: "keyed" } : {}) };
        if (record) record.ack = ack;
        return json(202, ack);
      }
      if (send) meta.sends.delete(send.key);
    }
    // Accepted: store the files in this (the receiving) session's scope, once.
    let refs: FileRef[] = [];
    if (files.length) {
      try {
        refs = this.attachments!.put(sessionId, files, { from: principal, ...(typeof requestKey === "string" ? { requestKey } : {}) });
      } catch (error) {
        if (error instanceof FileError) return json(error.status, error.body());
        throw error;
      }
    }
    // Record before scheduling: an idle stream appends the input synchronously.
    const record: SendRecord | undefined = send
      ? this.rememberSend(meta, send.key, { streamId, digest: send.digest, status: 202, ack: {}, at: this.clock(), state: "pending" })
      : undefined;
    let result: ReturnType<HarnessServer["enqueue"]>;
    try {
      result = this.enqueue(sessionId, stream, streamId, principal, body.text, images, false, undefined, requestKey as string | undefined, undefined, refs);
    } catch (error) {
      if (send) meta.sends.delete(send.key);
      // Never accepted: nothing of this send stays stored.
      if (refs.length) this.attachments!.discard(sessionId, refs.map(r => r.id));
      throw error;
    }
    const ack: Record<string, unknown> = result.queued
      ? { queued: true, position: result.position, streamId }
      : { accepted: true, streamId };
    if (record) {
      ack.requestKey = requestKey;
      // Capability: this path keys message.user, message.dropped and the
      // queue listing for this caller and stream. Steered and agent-inbox
      // acks never carry it.
      ack.pickup = "keyed";
      record.ack = ack;
      if (result.queued && record.state === "pending") record.item = result.item;
    }
    return json(202, ack);
  }

  private clock(): number {
    return this.o.now?.() ?? Date.now();
  }

  private sendKey(streamId: string, principal: Principal, requestKey: string): string {
    return `${streamId}\0${pkey(principal)}\0${requestKey}`;
  }

  private sendQueued(meta: SessionMeta, record: SendRecord): boolean {
    return !!record.item && !!meta.streams.get(record.streamId)?.queue.includes(record.item);
  }

  /** A live record, or undefined once its window has passed. A still-queued
   *  input keeps its record so a retry never queues it twice. */
  private findSend(meta: SessionMeta, key: string): SendRecord | undefined {
    const record = meta.sends.get(key);
    if (record && this.clock() - record.at > SEND_WINDOW_MS && !this.sendQueued(meta, record)) {
      meta.sends.delete(key);
      return undefined;
    }
    return record;
  }

  private rememberSend(meta: SessionMeta, key: string, record: SendRecord): SendRecord {
    const now = this.clock();
    for (const [k, r] of meta.sends)
      if (now - r.at > SEND_WINDOW_MS && !this.sendQueued(meta, r)) meta.sends.delete(k);
    // Keep the newest SEND_LIMIT per session; still-queued inputs are kept.
    while (meta.sends.size >= SEND_LIMIT) {
      const oldest = [...meta.sends].find(([, r]) => !this.sendQueued(meta, r));
      if (!oldest) break;
      meta.sends.delete(oldest[0]);
    }
    meta.sends.set(key, record);
    return record;
  }

  /** Factory/agent sessions deliver through their own inbox: a keyed send
   *  gets ack replay and the echoed key; a failed answer is never recorded. */
  private async keyedAgentAck(
    meta: SessionMeta,
    streamId: string,
    requestKey: string,
    send: { key: string; digest: string },
    response: Response,
    keyedPickup: boolean,
  ): Promise<Response> {
    if (response.status < 200 || response.status > 299) return response;
    const body = await response.clone().json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return response;
    const ack = { ...body, requestKey, ...(keyedPickup ? { pickup: "keyed" } : {}) };
    // A keyed inbox reports pickup and drops, so the record follows them.
    // Without one, the ack is all the host can vouch for.
    const existing = meta.sends.get(send.key);
    if (existing && existing.state !== "pending") {
      existing.status = response.status;
      existing.ack = ack;
    } else {
      this.rememberSend(meta, send.key, { streamId, digest: send.digest, status: response.status, ack, at: this.clock(), state: keyedPickup ? (existing?.state ?? "pending") : "started" });
    }
    return json(response.status, ack);
  }

  /** Steer the running turn with a human correction. A keyed one is stamped
   *  on its message.user when consumed, and dropped to its author if the
   *  turn ends first. */
  private steerKeyed(sessionId: string, meta: SessionMeta, stream: Stream, streamId: string, principal: Principal, text: string, requestKey?: string): boolean {
    if (!requestKey) return stream.loop.trySteer(principal, text);
    return stream.loop.trySteer(principal, text, {
      requestKey,
      hooks: { dropped: (aborted) => this.dropInput(sessionId, meta, streamId, { principal, text, requestKey }, aborted ? "stopped" : "failed") },
    });
  }

  /** For an agent inbox: steer a keyed owner send into the running turn. */
  steerInput(sessionId: string, principal: Principal, text: string, requestKey?: string, streamId = "main"): boolean {
    const meta = this.sessions.get(sessionId);
    const stream = meta?.streams.get(streamId);
    if (!meta || !stream) return false;
    return this.steerKeyed(sessionId, meta, stream, streamId, principal, text, requestKey && REQUEST_KEY.test(requestKey) ? requestKey : undefined);
  }

  /** For an agent inbox: a keyed input it held will never run. */
  /** extra.cause refines a "failed" drop (#1631: an image send whose
   *  re-attachment window expired). It rides on the message.dropped payload. */
  inputDropped(sessionId: string, principal: Principal, requestKey: string, reason: DropReason, streamId = "main", extra?: DropExtra): void {
    const meta = this.sessions.get(sessionId);
    if (!meta || !REQUEST_KEY.test(requestKey)) return;
    this.dropInput(sessionId, meta, streamId, { principal, text: "", requestKey }, reason, extra);
  }

  /** A keyed input that leaves the queue without running: retire its key and
   *  tell its author alone. Agent and internal inputs carry no key. */
  private dropInput(sessionId: string, meta: SessionMeta, streamId: string, item: QueuedInput, reason: DropReason, extra?: DropExtra): void {
    // Its files were never delivered: gc removes them after the send window.
    if (item.files?.length) this.attachments?.drop(sessionId, item.files.map(f => f.id));
    if (!item.requestKey || item.internal) return;
    const key = this.sendKey(streamId, item.principal, item.requestKey);
    const record = meta.sends.get(key);
    if (record?.state === "dropped") return; // already retired and reported
    if (record) {
      record.state = "dropped";
      record.reason = reason;
      record.item = undefined;
    } else {
      // No ack record (evicted, or the host restarted since the send): keep a
      // tombstone so a retry is refused instead of creating new work.
      this.rememberSend(meta, key, { streamId, digest: "", status: 409, ack: {}, at: this.clock(), state: "dropped", reason });
    }
    try {
      this.o.ledger.append(
        sessionId,
        {
          kind: "message.dropped",
          author: { kind: "system", id: "queue" },
          payload: { requestKey: item.requestKey, streamId, reason, ...(extra?.cause === "attachment_expired" ? { cause: extra.cause } : {}) },
          requestKey: item.requestKey,
          audience: pkey(item.principal),
        },
        // Off the conversation branch: it never becomes model context.
        { advanceLeaf: false, ...(streamId === "main" ? {} : { streamId }) },
      );
    } catch { /* a closing ledger must not block shutdown; the record is already terminal */ }
  }

  private markStarted(meta: SessionMeta, streamId: string, principal: Principal, requestKey: string, text?: string, images?: ImageAttachment[], files?: FileRef[]): void {
    const key = this.sendKey(streamId, principal, requestKey);
    const record = meta.sends.get(key);
    if (record && record.state !== "dropped") {
      record.state = "started";
      record.item = undefined;
    } else if (!record && text !== undefined) {
      // Delivered from a durable inbox after the ack cache was lost: a retry
      // of the same body replays a started ack instead of running again.
      this.rememberSend(meta, key, {
        streamId, digest: sendDigest(text, images ?? [], files ?? []), status: 202,
        ack: { accepted: true, streamId, requestKey, pickup: "keyed" }, at: this.clock(), state: "started",
      });
    }
  }

  /**
   * The scheduler itself: one writer per stream, with an attributed queue.
   * `done` resolves when this stream drains, which an in-process caller (the
   * host's own terminal) awaits and an HTTP caller ignores.
   */
  private enqueue(
    sessionId: string,
    stream: Stream,
    streamId: string,
    principal: Principal,
    text: string,
    images: ImageAttachment[],
    internal = false,
    initiator?: UserPrincipal,
    requestKey?: string,
    wake?: QueueWake,
    files?: FileRef[],
  ): { queued: boolean; position?: number; done: Promise<void>; item?: QueuedInput } {
    if (this.stopping) throw new Error("Host stopping");
    const meta = this.sessions.get(sessionId)!;
    const input: QueuedInput = {
      principal, text, images,
      ...(files?.length ? { files } : {}),
      ...(internal ? { internal } : {}),
      ...(initiator ? { initiator } : {}),
      ...(requestKey !== undefined && !internal ? { requestKey, queuedAt: this.clock() } : {}),
      ...(wake ? { wake } : {}),
    };
    if (stream.running) {
      stream.queue.push(input);
      // A queued machine input leaves no visible draft.
      if (!internal && !wake) this.o.ledger.append(
        sessionId,
        { kind: "draft.updated", author: principal, payload: { queued: text, streamId } },
        streamId === "main" ? {} : { advanceLeaf: false, streamId },
      );
      return { queued: true, position: stream.queue.length, done: stream.idle ?? Promise.resolve(), item: input };
    }
    stream.running = true;
    const runNext = async (next: QueuedInput): Promise<void> => {
      const author = next.principal;
      const machine = next.internal === true;
      // A machine turn's whole reaction stays off human surfaces, not just its input.
      const scope = streamId === "main" ? undefined : streamId;
      if (machine) this.o.ledger.internalTurn(sessionId, scope, true);
      let appended = false;
      try {
        await stream.loop.runTurn(author, next.text, {
          queue: stream.queue,
          images: next.images ?? [],
          ...(machine ? { internal: true } : {}),
          // Each input runs for its own initiator, never one inherited from the turn before.
          ...(next.initiator ? { initiator: next.initiator } : {}),
          ...(next.requestKey ? { requestKey: next.requestKey } : {}),
          ...(next.wake ? { wake: next.wake } : {}),
          ...(next.files?.length ? { files: next.files } : {}),
          onInput: (key, from, text, images, files) => {
            if (key === next.requestKey && pkey(from) === pkey(author)) appended = true;
            this.markStarted(meta, streamId, from, key, text, images, files);
          },
          // In a delivered message.user: kept until retention.
          onFiles: (files) => this.attachments?.delivered(sessionId, files.map(f => f.id)),
          keepImages: (images, from, key) => this.attachments?.keepImages(sessionId, images, { from, ...(key ? { requestKey: key } : {}) }),
        });
      } catch (e) {
        // A turn that throws used to vanish: the message was on the ledger,
        // nothing ran, and no client was told anything. Record it so the
        // failure reaches every participant instead of looking like a hang.
        this.o.ledger.append(
          sessionId,
          {
            kind: "turn.completed",
            author: { kind: "agent", id: "main" },
            payload: {
              stopReason: "error",
              error: e instanceof Error ? e.message : String(e),
              // It used tokens before it failed.
              ...(tokensOf(e) ? { usage: tokensOf(e) } : {}),
              // Structured, so a scheduler blocks refused work instead of matching text.
              ...(e instanceof InitiatorRefused || e instanceof NoModelOutput ? { code: e.code } : {}),
              // Typed refusals clients act on, e.g. an engine that cannot run the selected effort.
              ...(e instanceof EffortUnsupported ? { code: e.code } : {}),
              // Which accounts, and until when. Only their person receives it (eventFor).
              ...(e instanceof NoAccount ? { code: e.code, noAccount: e.detail } : {}),
              requestedBy: author,
            },
          },
          streamId === "main" ? {} : { advanceLeaf: false, streamId },
        );
      } finally {
        if (machine) this.o.ledger.internalTurn(sessionId, scope, false);
        // The turn ended without ever recording this input: it was not delivered.
        if (next.requestKey && !appended) this.dropInput(sessionId, meta, streamId, next, "failed");
        // Unkeyed input with files that never reached the ledger: release them too. A no-op once delivered.
        else if (next.files?.length) this.attachments?.drop(sessionId, next.files.map(f => f.id));
        const following = stream.queue.shift();
        if (following) await runNext(following);
        else stream.running = false;
      }
    };
    // Fire-and-stream: the response acknowledges; results arrive on the WS.
    const done = runNext(input);
    done.catch(() => {});
    stream.idle = done;
    return { queued: false, done };
  }

  private async handleBranch(
    sessionId: string,
    meta: SessionMeta,
    principal: Principal,
    task: string,
  ): Promise<Response> {
    const streamId = `st_${randomBytes(6).toString("base64url")}`;
    // Awareness event ON THE MAIN LINE: the main conversation (and its next
    // model turn) knows who branched and why. The stream forks AT this event,
    // so the stream's agent starts with the same knowledge.
    const started = this.o.ledger.append(sessionId, {
      kind: "branch.started",
      author: principal,
      payload: { by: pname(principal), task, streamId },
    });
    const cursor = this.o.ledger.cursor(sessionId, started.id, streamId);
    const ws = (await this.o.createStreamWorkspace?.(sessionId, streamId)) ?? null;
    // The stream's agent owns its own merge: it confirms with the user, then
    // calls merge_stream with ITS summary of the work — nobody types /merge.
    // On conflicts the tool reports them and the stream stays alive to retry.
    const mergeTool: ToolDef = {
      spec: {
        name: "merge_stream",
        description:
          "Merge this parallel stream's work back into the main workspace and close the stream. " +
          "Call only when the task is complete and the user has confirmed. " +
          "If it reports conflicts, fix them in your workspace and call again.",
        inputSchema: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description: "One-paragraph summary of what this stream accomplished, for the main conversation.",
            },
          },
          required: ["summary"],
        },
      },
      grounded: false,
      capability: () => null,
      run: async (input, ctx) => {
        const { summary } = input as { summary?: string };
        if (typeof summary !== "string" || summary.length === 0) {
          throw new Error("merge_stream: 'summary' must be a non-empty string");
        }
        const r = await this.finishStream(sessionId, streamId, summary, ctx.author);
        return r.ok
          ? `merged into the main workspace — the stream is closed. ${r.output}`
          : `merge FAILED — resolve these conflicts in your workspace, then call merge_stream again:\n${r.output}`;
      },
    };
    const brief =
      `You are working in a parallel stream (${streamId}) forked from the main conversation by ` +
      `${pname(principal)}, on this task: ${task}. Your file changes happen in an isolated git worktree; ` +
      `the main conversation continues without you and only sees a note that this stream exists. ` +
      `When the task is complete, confirm with the user that they want it merged, then call merge_stream ` +
      `with a clear summary of what you did. If merge_stream reports conflicts, resolve them and call it again.`;
    const loop = this.o.makeLoop(
      sessionId,
      cursor,
      this.o.broker,
      (id, signal) => this.awaitApproval(id, signal, streamId),
      this.rosterFor(sessionId),
      { streamId, ...(ws ? { workspaceDir: ws.dir } : {}), extraTools: [mergeTool], extraSystem: [brief] },
    );
    loop.onCallRuns = (callId) => this.callDecided(callId);
    meta.streams.set(streamId, {
      loop,
      running: false,
      queue: [],
      cursor,
      startedBy: pkey(principal),
      startedByName: pname(principal),
      task,
      ...(ws ? { workspaceDir: ws.dir } : {}),
    });
    return json(200, { streamId, ...(ws ? { workspaceDir: ws.dir } : {}) });
  }

  /** The one merge path, shared by the agent's merge_stream tool and the
   *  HTTP /merge override. Success: branch.merged on the MAIN LINE (so the
   *  main conversation knows what landed, without the transcript) and the
   *  stream is closed. Failure: the failed attempt is also on the main line,
   *  but the stream STAYS ALIVE so conflicts can be fixed and retried. */
  private async finishStream(
    sessionId: string,
    streamId: string,
    summary: string,
    author: Principal,
  ): Promise<{ ok: boolean; output: string }> {
    const meta = this.sessions.get(sessionId);
    const stream = meta?.streams.get(streamId);
    if (!meta || !stream) return { ok: false, output: `unknown stream ${streamId}` };
    const merge = (await this.o.mergeStreamWorkspace?.(sessionId, streamId)) ?? {
      ok: true,
      output: "shared workspace, nothing to merge",
    };
    this.o.ledger.append(sessionId, {
      kind: "branch.merged",
      author,
      payload: {
        by: stream.startedByName ?? pname(author),
        streamId,
        task: stream.task ?? "",
        summary,
        mergeOk: merge.ok,
        mergeOutput: merge.output,
      },
    });
    if (merge.ok) meta.streams.delete(streamId);
    return merge;
  }

  private async handleMerge(
    sessionId: string,
    _meta: SessionMeta,
    streamId: string,
    stream: Stream,
    principal: Principal,
  ): Promise<Response> {
    if (stream.running || stream.queue.length > 0) {
      return json(409, { error: "stream is mid-turn; wait for it to finish before merging" });
    }
    const events = stream.cursor?.streamEvents() ?? [];
    // Summary for a manual merge: dedicated summarizer if wired, else the
    // stream's final agent message — always something, never a blank merge.
    let summary = "(no work happened on this stream)";
    if (this.o.summarizeStream) {
      summary = await this.o.summarizeStream(events);
    } else {
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i]!.kind === "message.agent") {
          summary = String(events[i]!.payload);
          break;
        }
      }
    }
    const merge = await this.finishStream(sessionId, streamId, summary, principal);
    return json(200, { merged: merge.ok, mergeOk: merge.ok, mergeOutput: merge.output, summary });
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const SECRET_PATTERNS: [RegExp, string][] = [
  // A value the host already masked ([hidden] or [redacted]) stays as it is.
  [/((?:token|secret|password|passwd|api[_-]?key|authorization|credential)s?["']?\s*[=:]\s*)(?!\[(?:hidden|redacted)\])(?:bearer\s+)?("[^"]*"|'[^']*'|[^\s,}'"]+)/gi, "$1[redacted]"],
  [/(\bbearer\s+)(?!\[(?:hidden|redacted)\])[^\s"']+/gi, "$1[redacted]"],
  [/\b(?:sk-ant-[\w-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)/g, "[redacted]"],
];
/** Credential-looking values replaced; layout kept. */
export function maskSecrets(text: string): string {
  for (const [re, to] of SECRET_PATTERNS) text = text.replace(re, to);
  return text;
}
/** A short, masked summary of a gated call for the owner's list: the command,
 *  path or URL when there is one, then the host's own summary (a native
 *  action's preview), otherwise only the field names. Never the raw input.
 *  Characters that can't be seen are written out. */
export function approvalDetails(input: unknown, summary?: string): string {
  const o = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
  const main = o && ["command", "cmd", "path", "file_path", "url", "query"].map((k) => o[k]).find((v) => typeof v === "string" && v.length > 0);
  let text = typeof main === "string" ? main : typeof input === "string" ? input : summary ? summary :
    o ? "fields: " + Object.keys(o).slice(0, 12).join(", ") : "";
  text = visibleText(maskSecrets(text)).replace(/\s+/g, " ").trim();
  return text.length > 200 ? text.slice(0, 199) + "…" : text;
}
