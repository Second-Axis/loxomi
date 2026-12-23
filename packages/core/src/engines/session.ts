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

export interface SessionRequest {
  /** Present only for an owner-authorized native coding turn. The CLI owns
   * execution and asks for a decision only when its own policy requires it. */
  nativeTools?: {
    /** This turn may use coordination tools only. The CLI's own tools stay
     *  off, and the turn continues the agent's native session. */
    off?: boolean;
    /** This agent checks things and reports. The CLI's own file editing tools stay off. */
    noEdits?: boolean;
    confirm(tool: string, input: unknown): Promise<boolean>;
    /** step: a few words on what the call does. Never a command, a full path or file content. */
    trace(callId: string, tool: string, phase: "started" | "completed" | "failed", step?: string): void;
    /** #178: an absolute directory a finished CLI tool call worked in (see workdirOf), for the branch the
     *  conversation header shows. Host-side only: never shown to the model. */
    workdir?(dir: string): void;
  };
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
  steering: () => Array<string | { text: string; wake: true; id: string }>;
  /** Peek at a batch without consuming it. Commit only on a provider acknowledgement. */
  previewSteering?: () => { text: string; accept(): void; /** Every joined input is a host Queue wake. */ wake?: true } | undefined;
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
  nativeTools?: Omit<NonNullable<SessionRequest["nativeTools"]>, "off"> & { benchmark?: boolean };
  account: Account;
  /** Who this attempt is billed to. Adapters re-check holder-only accounts against it at launch. */
  initiator?: UserPrincipal;
  cwd: string;
  prompt: string;
  /** The prompt is a host Queue wake reference, not anyone's words. Adapters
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
