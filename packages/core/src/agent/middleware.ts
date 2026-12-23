// The middleware spine (DESIGN.md §9): six hooks, onion-ordered — before_*
// run in declaration order, after_* and wrap_* unwind in reverse. The harness
// is model + tools + middleware + prompt; built-ins ship AS middleware so
// every one of them is replaceable by passing your own with the same shape.

import type { Principal } from "../types";
import { decideToolCall, type PolicyMap } from "../policy/patterns";
import type { ProviderEvent, ProviderRequest } from "./provider";
import type { TurnResult } from "./loop";

export interface MiddlewareCtx {
  sessionId: string;
  author: Principal;
}

export interface ToolInvocation {
  tool: string;
  input: unknown;
  requester: Principal;
}

export interface Middleware {
  name: string;
  /** Once, at the start of a turn. */
  beforeAgent?(ctx: MiddlewareCtx): void | Promise<void>;
  /** Before each model call; return a (new) request to replace it. */
  beforeModel?(req: ProviderRequest, ctx: MiddlewareCtx): ProviderRequest | void;
  /** Around each model call. Call next() to proceed. */
  wrapModelCall?(req: ProviderRequest, next: () => Promise<ProviderEvent[]>, ctx: MiddlewareCtx): Promise<ProviderEvent[]>;
  /** Around each tool execution (after capability gating). Throw to block —
   *  the error lands in the tool result the model sees. */
  wrapToolCall?(invocation: ToolInvocation, next: () => Promise<string>, ctx: MiddlewareCtx): Promise<string>;
  /** After each model call's events are collected, before tools run. */
  afterModel?(events: ProviderEvent[], ctx: MiddlewareCtx): void;
  /** Once, when the turn completes. */
  afterAgent?(result: TurnResult, ctx: MiddlewareCtx): void;
}

// ---------------------------------------------------------------------------
// Built-in: pattern policy (DESIGN.md §6.2), the allow/ask/deny layer as
// MIDDLEWARE. "deny" blocks; "ask" and "route-to-owner" block with a review
// instruction. Where the loop's own `policy` option is wired (chat, serve,
// org serve), prefer THAT — it parks "ask" on the real approval flow instead
// of blocking. This middleware remains for embedders without an approval
// channel. Fallback is "allow": a policy restricts what it names, it does
// not close the world.

export function policyMiddleware(policy: PolicyMap | (() => PolicyMap)): Middleware {
  const current = () => (typeof policy === "function" ? policy() : policy);
  return {
    name: "pattern-policy",
    async wrapToolCall(invocation, next) {
      const decision = decideToolCall(current(), invocation.tool, invocation.input);
      if (decision === "deny") {
        throw new Error(
          `org policy denies this ${invocation.tool} call. Do not retry it; take another approach or tell the user what the policy blocked.`,
        );
      }
      if (decision === "ask" || decision === "route-to-owner") {
        throw new Error(
          `org policy requires human review for this ${invocation.tool} call. Ask the user to confirm or perform it themselves; do not retry the call unprompted.`,
        );
      }
      return next();
    },
  };
}

// ---------------------------------------------------------------------------
// Built-in: doom-loop detection. N consecutive identical tool calls → the
// call is blocked with an instruction to change strategy. Shipped as
// middleware precisely so it can be removed or replaced.

export function loopDetectionMiddleware(maxRepeats = 3): Middleware {
  let lastKey = "";
  let repeats = 0;
  return {
    name: "loop-detection",
    async wrapToolCall(invocation, next) {
      const key = `${invocation.tool}:${JSON.stringify(invocation.input)}`;
      if (key === lastKey) {
        repeats++;
        if (repeats >= maxRepeats) {
          throw new Error(
            `loop-detection: this exact ${invocation.tool} call has now been made ${repeats + 1} times in a row. ` +
              "Stop repeating it — change strategy, inspect intermediate state, or ask the user.",
          );
        }
      } else {
        lastKey = key;
        repeats = 0;
      }
      return next();
    },
  };
}
