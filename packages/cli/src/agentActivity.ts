// #2320: one transient activity line per worker, for the owner's /agents rows.
// Raw Queue turns stay hidden (#394/#512/#656); this projection says only what
// kind of thing the worker is doing now. It carries enumerated values and times,
// never prompts, replies, intents, ids, paths, tool names, arguments or results.
// The job an agent is on also shows its last steps in a few words: never a command, a path or a result.
import type { LedgerEvent } from "@secondaxis/core";
import { shellCommandName } from "./shellCommandName";

export type ActivityState = "working" | "waiting_approval" | "waiting_answer" | "idle" | "offline";
export type ToolCategory = "read" | "edit" | "shell" | "web" | "git" | "queue" | "other";
/** state; tool only while working (absent = thinking or waiting on the model); since = last change; at = read time. */
export interface Activity { state: ActivityState; tool?: ToolCategory; since: string; at: string }

/** Fixed map from a built-in tool's spec name. Everything else, including every MCP tool, is "other". */
const CATEGORY: Record<string, ToolCategory> = {
  read: "read", ls: "read", glob: "read", grep: "read", attachment: "read", recall_session: "read",
  memory_search: "read", skill: "read", contracts_for: "read", factory_skill: "read",
  write: "edit", edit: "edit", memory_save: "edit", skill_save: "edit",
  bash: "shell",
  web_search: "web", web_fetch: "web",
  list_agents: "queue", chat_link: "queue",
  // Native engine names, should an engine report its own tools.
  Read: "read", LS: "read", Glob: "read", Grep: "read", Write: "edit", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit",
  commandExecution: "shell", fileChange: "edit", Bash: "shell", WebFetch: "web", WebSearch: "web",
};

export function toolCategory(name: unknown): ToolCategory {
  if (typeof name !== "string" || name.startsWith("mcp__")) return "other";
  if (Object.hasOwn(CATEGORY, name)) return CATEGORY[name]!;
  if (name.startsWith("factory_")) return "queue";
  return "other";
}

/** What the host knows about one worker right now. */
export interface ActivitySignals {
  /** Paused, or no registered session. */
  offline: boolean;
  /** The main stream's turn is running. */
  working: boolean;
  /** A live approval is waiting for this worker's session. */
  approval: boolean;
  /** A question from this worker's session is waiting for an answer. */
  question: boolean;
}

/** Events only the worker itself causes. Notices the host files in its session are not signs of life. */
const SIGNS_OF_LIFE = new Set(["tool.call", "tool.result", "ext.native.tool", "ext.engine.usage", "message.agent", "ext.queue.wake"]);

/** One thing an agent did on its job, in a few words. */
export interface Step { at: string; text: string }
export const STEPS = 6;

/** What a running call is, for a note: the short name of a shell command, or the tool's own name. Never an argument. */
function callName(tool: string, command: unknown) {
  const name = tool.replace(/^(claude|codex)\./, "");
  return name === "background" ? "a background job" : name === "mcp" || name === "mcpToolCall" ? "an MCP tool"
    : toolCategory(name) === "shell" ? (typeof command === "string" ? command : shellCommandName(undefined)) : "the tool " + name;
}

type OpenCall = { tool: ToolCategory; name: string; since: number };

/** Tracks open tool calls per session (main stream) and when each worker's projected state last changed. */
export class ActivityTracker {
  private open = new Map<string, Map<string, OpenCall>>();
  private asked = new Map<string, number>();
  private memo = new Map<string, { key: string; since: number }>();
  private seen = new Map<string, number>();
  private recent = new Map<string, Step[]>();

  /** Feed main-stream ledger events. Returns true when the event can change a projection. */
  observe(e: LedgerEvent): boolean {
    this.observeAsk(e);
    if (e.streamId) return false;
    if (SIGNS_OF_LIFE.has(e.kind)) this.seen.set(e.sessionId, Date.parse(e.ts));
    const p = e.payload as { tool?: unknown; callId?: unknown; phase?: string; step?: unknown; intent?: unknown; command?: unknown; input?: unknown } | null;
    const native = e.kind === "ext.native.tool";
    if ((e.kind === "tool.call" || (native && p?.phase === "started")) && typeof p?.callId === "string") {
      const calls = this.open.get(e.sessionId) ?? new Map<string, OpenCall>();
      const tool = toolCategory(native && typeof p.tool === "string" ? p.tool.replace(/^(claude|codex)\./, "") : p.tool);
      const command = native ? p.command : tool === "shell" ? shellCommandName((p.input as { command?: unknown } | null)?.command) : undefined;
      calls.set(p.callId, { tool, name: callName(String(p.tool), command), since: Date.parse(e.ts) });
      this.open.set(e.sessionId, calls);
      // Queue bookkeeping is not a step: the agent's progress notes say it better.
      const text = native ? p.step : tool === "queue" ? undefined : p.intent;
      const steps = this.recent.get(e.sessionId) ?? [];
      if (typeof text === "string" && text.trim() && steps.at(-1)?.text !== text)
        this.recent.set(e.sessionId, [...steps, { at: e.ts, text: text.slice(0, 120) }].slice(-STEPS));
      return true;
    }
    if ((e.kind === "tool.result" || native) && typeof p?.callId === "string") {
      this.open.get(e.sessionId)?.delete(p.callId);
      return true;
    }
    if (e.kind === "turn.completed") {
      this.open.delete(e.sessionId);
      this.recent.delete(e.sessionId);
      return true;
    }
    return ["message.user", "approval.requested", "approval.resolved", "question.asked", "question.answered", "ext.queue.wake"].includes(e.kind);
  }

  /** The most recent tool call still running on the session's main stream. */
  tool(session: string): ToolCategory | undefined {
    const calls = this.open.get(session);
    return calls && calls.size ? [...calls.values()].at(-1)!.tool : undefined;
  }

  /** That call, with a name a note can show and the time it started. */
  running(session: string): { id: string; name: string; since: number } | undefined {
    const last = [...this.open.get(session) ?? []].at(-1);
    return last && { id: last[0], name: last[1].name, since: last[1].since };
  }

  /** When a live approval or question was asked, on any stream. */
  askedAt(id: string) { return this.asked.get(id); }
  private observeAsk(e: LedgerEvent) {
    const p = e.payload as { approvalId?: unknown; id?: unknown } | null;
    const id = e.kind.startsWith("approval.") ? p?.approvalId : e.kind.startsWith("question.") ? p?.id : undefined;
    if (typeof id !== "string") return;
    if (e.kind === "approval.requested" || e.kind === "question.asked") this.asked.set(id, Date.parse(e.ts));
    else this.asked.delete(id);
  }

  /** What the running turn did last, oldest first. */
  steps(session: string): readonly Step[] {
    return this.recent.get(session) ?? [];
  }

  /** How long, in ms, a running turn has waited in silence on something it started.
   *  0 while the model is working: the CLI adapter ends a turn whose model hangs. */
  quiet(session: string, now: number) {
    const seen = this.seen.get(session);
    return seen !== undefined && this.open.get(session)?.size ? Math.max(0, now - seen) : 0;
  }

  /** The projection for one worker. since moves only when state or tool changes. */
  project(worker: string, session: string | undefined, s: ActivitySignals, now: number, at = now): Activity {
    const state: ActivityState = s.approval ? "waiting_approval" : s.question ? "waiting_answer" : s.working ? "working" : s.offline ? "offline" : "idle";
    const tool = state === "working" && session ? this.tool(session) : undefined;
    // A call waiting for approval stays open; nothing is running once idle or offline.
    if ((state === "idle" || state === "offline") && session) this.open.delete(session);
    const key = state + "/" + (tool ?? "");
    const prior = this.memo.get(worker);
    const since = prior && prior.key === key ? prior.since : now;
    this.memo.set(worker, { key, since });
    return { state, ...(tool ? { tool } : {}), since: new Date(since).toISOString(), at: new Date(at).toISOString() };
  }
}
