import type { Effort, ToolSpec, ToolCallReq } from "../agent/provider";
import type { EffortSettings } from "../agent/effort";
import type { ImageAttachment } from "../agent/images";
import type { TurnResult } from "../agent/loop";
import type { LedgerLike } from "../ledger";
import type { Principal } from "../types";

export type UserPrincipal = Extract<Principal, { kind: "user" }>;

/** Thrown when work cannot be billed to its initiator: attribution, membership,
 *  capacity or an available subscription could not be verified. The host
 *  records `code` on turn.completed so a scheduler can block the work instead
 *  of re-running it under another identity. */
export class InitiatorRefused extends Error {
  readonly code = "initiator_refused" as const;
}

/** Thrown when a turn ended twice without any model output, the second time in
 *  a fresh native session. Nothing was done for the message. The host records
 *  `code` on turn.completed, so the message never counts as handled. */
export class NoModelOutput extends Error {
  readonly code = "no_output" as const;
}

/** A native CLI action as the CLI sent it. The host compares it and applies its rules to it. It is never stored or shown. */
export interface NativeExact {
  input: Record<string, unknown>;
  cwd: string;
}

export interface SessionRequest {
  /** Present only for an owner-authorized native coding turn. The CLI owns
   * execution and asks for a decision only when its own policy requires it. */
  nativeTools?: {
    /** This turn may use coordination tools only. The CLI's own tools stay
     *  off, and the turn continues the agent's native session. */
    off?: boolean;
    /** This agent checks things and reports. The CLI's own file editing tools stay off. */
    noEdits?: boolean;
    /** input: what the owner sees. call.exact: the action itself, only to recognize it again.
     *  call.waiting: the answer is false because the owner has not answered yet, with what to tell the agent. */
    confirm(tool: string, input: unknown, call?: { exact: NativeExact; waiting(note: string): void }): Promise<boolean>;
    /** step: a few words on what the call does. Never a command, a full path or file content.
     *  command: the short name of a shell command, such as "bun test". Never an argument. */
    trace(callId: string, tool: string, phase: "started" | "completed" | "failed", step?: string, command?: string): void;
    /** #178: an absolute directory a finished CLI tool call worked in (see workdirOf), for the branch the
     *  conversation header shows. Host-side only: never shown to the model. */
    workdir?(dir: string): void;
  };
  /** Someone other than the owner started this work, also when the owner has a word on it and it runs on their account.
   *  The engine then starts its CLI apart from the owner's own setup (Attempt.apart). */
  apart?: true;
  ledger: LedgerLike;
  sessionId: string;
  agent: Principal;
  author: Principal;
  /** Host-derived human whose request started this work. Capacity is chosen
   *  for this principal, not for the agent running the turn. Undefined on an
   *  agent turn means attribution is unknown, and a requester-aware pool must
   *  refuse it rather than fall back to the owner. */
  initiator?: UserPrincipal;
  instructions: string[];
  tools: ToolSpec[];
  deferredTools?: ToolSpec[];
  call: (request: ToolCallReq, signal?: AbortSignal) => Promise<string>;
  /** Input that joined the running turn. A Queue wake arrives as its typed
   *  reference, so an engine can keep it off the user-role channel. */
  steering: () => Array<string | { text: string; wake: true; id: string } | { text: string; board: true } | { text: string; agent: true }>;
  /** Peek at a batch without consuming it. Commit only on a provider acknowledgement. */
  previewSteering?: () => { text: string; /** See Attempt.prelude. */ prelude?: number; accept(): void; /** See SteerHooks.offered. */ offer?(receipt: string): void; /** The host wrote every joined input: Queue wakes and board news. */ wake?: true } | undefined;
  /** Notify a live adapter of new input. Returning from this hook never acknowledges it. */
  onSteering?: (notify: () => void) => () => void;
  signal: AbortSignal;
  /** Shared effort for clients using the original session engine API. */
  effort?: Effort | "ultra";
  settings?: EffortSettings;
  images?: ImageAttachment[];
}
export interface SessionEngine {
  id: string;
  authorize?(author: Principal): boolean;
  /** Owner-only preference for the next turn on this ledger branch. */
  sessionModel?(ledger: LedgerLike, sessionId: string, choice?: string): string;
  /** The choices sessionModel accepts on this branch, with real model names, and what Auto runs here. */
  modelOptions?(ledger: LedgerLike, sessionId: string): ModelOptions;
  run(req: SessionRequest): Promise<TurnResult>;
}

export type Engine = "claude" | "codex";
/** One model choice: the value sessionModel takes, the model's real name and the exact ID its engine is given.
 *  Auto has no provider or id. */
export type ModelOption = { value: string; name: string; provider?: Engine; id?: string };
/** One engine Auto may run, in routing order. engineDefault: no model is configured, so the engine runs its own
 *  default, which id and name report when the engine listed one. */
export type ModelPlanStep = { provider: Engine; id?: string; name: string; engineDefault?: true };
export type ModelOptions = { choices: ModelOption[]; auto?: ModelPlanStep[] };
export interface Account {
  provider: Engine;
  name: string;
  tags: string[];
  local?: boolean;
  /** Whose account this is ("user:<id>"), when a pool serves more than one person. Every turn records it. */
  holder?: string;
  /** The holder shares it, and this work is someone else's (docs/factory-team.md, "Sharing an account"). It gives the turn
   *  the model and nothing else: no CLI tools, and the adapter starts it apart from everything the holder set up. */
  lent?: true;
}
export type Limits = {
  used: number;
  resetsAt?: number;
  /** True when the provider reported this utilization; false when it was inferred from a status. */
  exact?: boolean;
  /** The provider's own name for the window this signal is about (Claude: rateLimitType), when it gave one. */
  kind?: string;
  /** The provider refused work for this window (Claude: status "rejected"). `used` is then 100 for
   *  routing; whether the provider also reported a utilization is `exact`. */
  limited?: true;
  /** The provider's own measurement as a 0–100 percentage, only when it sent one (Claude: utilization).
   *  Display reads this, never `used`, which is the routing value. */
  utilization?: number;
  /** The provider's own status for this window, only when it sent one of its documented values
   *  (Claude: rate_limit_info.status). Never derived from `used` or `utilization`. */
  status?: "allowed" | "allowed_warning" | "rejected";
};
export type Meter = TurnResult["usage"] & { context: number; window: number };
export type Outcome = "end" | "limit" | "context" | "auth" | "resume" | "aborted";
export interface Attempt {
  /** Present only when the CLI's own tools are on for this turn. */
  nativeTools?: Omit<NonNullable<SessionRequest["nativeTools"]>, "off"> & {
    benchmark?: boolean;
    /** The agent whose turn this is, the same in all its turns. Its shells may stop what they started before. */
    job?: string;
  };
  account: Account;
  /** A teammate's work, or work nobody is known to have started. The CLI must reach nothing of the owner's: not their
   *  settings, instructions, skills, memory, hooks or apps, nor a file that the prompt only names. */
  apart?: true;
  /** Whose work this is. Adapters re-check at launch that this person may use the account. */
  initiator?: UserPrincipal;
  /** The turn this attempt belongs to, for the record a holder sees of who used a shared account. */
  turn?: { id: string; agent: string };
  cwd: string;
  prompt: string;
  /** How many characters at the start of `prompt` are not the words of the person who wrote the message: history, board
   *  news, a wake, another agent's message. They can quote anyone, so an adapter must keep its CLI from acting on them,
   *  such as by reading a file they name with @. */
  prelude?: number;
  /** The prompt is a host Queue wake reference or an agent's scheduled wake-up, not a person's words. Adapters
   *  send it through the provider's least user-like supported channel. */
  wake?: boolean;
  /** The adapter reports how a wake prompt went out: "synthetic" (marked as
   *  not from the user) or "text" (a plain user-role reference). */
  inputChannel?: (channel: "synthetic" | "text") => void;
  instructions: string;
  resume?: string;
  resumeModel?: string;
  tools: ToolSpec[];
  deferredTools?: ToolSpec[];
  call: SessionRequest["call"];
  previewSteering?: SessionRequest["previewSteering"];
  onSteering?: SessionRequest["onSteering"];
  signal: AbortSignal;
  /** The engine-native level name (e.g. Claude "ultracode", Codex "ultra"). */
  effort?: string;
  images?: ImageAttachment[];
  model?: (model: string, state: "selected" | "rejected") => void;
  /** The native session this turn runs in, as soon as it is known. A host that is killed can say no more. */
  nativeSession?: (id: string) => void;
  /** What the adapter actually sent for effort. null with a reason when the
   *  selected model does not offer the requested level and nothing was sent. */
  effortResult?: (requested: string, sent: string | null, reason?: string) => void;
  text: (value: string) => void;
  usage: (meter: Meter) => void;
  quota: (limits: Limits) => void;
}
export interface Adapter {
  run(turn: Attempt): Promise<{ outcome: Outcome; session?: string }>;
}
