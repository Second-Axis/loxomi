// What a teammate receives of an agent chat's events (docs/factory-team.md, "Asks and approvals in a chat"). A chat is
// shared, but an ask or an approval in it is put to one person. An agent reads it with its tools in whatever turn it is
// in, so the event can't be trusted to say whom it is for. The rule is applied as an event is sent, from LM's own records
// of asks and tasks. So it covers events from before the rule, and a replay shows the same as the live chat.
import { actionDigest, type LedgerEvent, type OwnerAsk, type TaskActivity } from "@secondaxis/core";

/** Stands where something was taken out. */
export const WITHHELD = "Not shown here: this is for the person it was put to.";

/** Answers of these tools are for the person of the turn, whole. */
const PERSONAL: ReadonlySet<string> = new Set(["factory_ask_owner", "factory_withdraw_ask", "factory_inbox", "pending_approvals", "resolve_approval",
  "approval_history", "past_sessions"]);
/** Tools whose answers may hold something for one person only. */
const readsForOne = (tool: unknown): tool is string => typeof tool === "string" && (tool === "factory_task" || PERSONAL.has(tool));

/** What a chat's record says about its calls, kept up with each event. */
export class ChatCalls {
  private readonly readers = new Map<string, string>();
  /** The calls without a result, each as the action it is. */
  private readonly running = new Map<string, string>();
  private readonly deciders = new Map<string, string>();
  note({ kind, payload }: LedgerEvent) {
    const p = fields(payload), { callId } = p;
    if (typeof callId !== "string") return;
    if (kind === "tool.call") {
      if (readsForOne(p.tool)) this.readers.set(callId, p.tool);
      this.running.set(callId, actionDigest(String(p.tool), p.input));
    } else if (kind === "approval.requested") {
      const { kind, id } = fields(p.owner), decider = kind === "user" ? String(id) : "";
      for (const key of [callId, this.running.get(callId)]) if (key) this.deciders.set(key, decider);
    } else if (kind === "tool.result") this.running.delete(callId);
  }
  /** Which of the tools above a call was. */
  readerOf(callId: string): string | undefined { return this.readers.get(callId); }
  /** Who was asked about this call. The same action again asks nobody anew: it joins the request or runs on its answer. */
  deciderOf(callId: string, tool: string, input: unknown): string | undefined {
    return this.deciders.size ? this.deciders.get(callId) ?? this.deciders.get(actionDigest(tool, input)) : undefined;
  }
}

export type ReaderRecords = {
  /** What one person reads of a task's history: the same as on the Queue. */
  historyFor(activity: TaskActivity[], reader: string): TaskActivity[];
  ask(id: string): OwnerAsk | undefined;
  callsOf(session: string): Pick<ChatCalls, "readerOf" | "deciderOf">;
};
/** That a call waits, for which tool, and on whom. Not what it would do, nor why. */
const SHOWN_OF_APPROVAL = ["approvalId", "callId", "capability", "owner", "tool", "confirmation"];
type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const parsed = (text: unknown): Fields => { try { return fields(JSON.parse(String(text))); } catch { return {}; } };

/** Words an agent wrote for the owner about a task. The Queue shows them to the owner alone. */
function withoutOwnerText(input: unknown): unknown {
  const { ownerText: _, ...rest } = fields(input);
  return Array.isArray(rest.jobs) ? { ...rest, jobs: rest.jobs.map((job) => { const { ownerText: _, ...own } = fields(job); return own; }) } : rest;
}

/** The event as `reader` gets it, who isn't the owner. null: it isn't sent to them. */
export function forReader(evt: LedgerEvent, reader: string, records: ReaderRecords): LedgerEvent | null {
  const p = fields(evt.payload), show = (payload: Fields): LedgerEvent => ({ ...evt, payload });
  switch (evt.kind) {
    case "tool.call": {
      if (typeof p.tool !== "string") return evt;
      const decider = records.callsOf(evt.sessionId).deciderOf(String(p.callId), p.tool, p.input);
      if (decider !== undefined && decider !== reader) return show({ tool: p.tool, callId: p.callId, input: { text: WITHHELD } });
      if (!p.tool.startsWith("factory_")) return evt;
      if (p.tool !== "factory_ask_owner" && p.tool !== "factory_withdraw_ask") return show({ ...p, input: withoutOwnerText(p.input) });
      // Whom a question went to is decided as the call runs. That person has it as a card of its own.
      const { intent: _, ...rest } = p, { task } = fields(p.input);
      return show({ ...rest, input: { ...(task !== undefined ? { task } : {}), text: WITHHELD } });
    }
    case "tool.result": {
      const tool = typeof p.callId === "string" ? records.callsOf(evt.sessionId).readerOf(p.callId) : undefined;
      if (!tool) return evt;
      const answer = parsed(p.output);
      if (tool === "factory_task" && Array.isArray(answer.activity))
        return show({ ...p, output: JSON.stringify({ ...answer, activity: records.historyFor(answer.activity as TaskActivity[], reader) }) });
      const ask = fields(answer.ask).id;
      return typeof ask === "string" && records.ask(ask)?.askedOf === reader ? evt : show({ ...p, output: WITHHELD });
    }
    // Who decides about a call reads what it would do. Everybody else reads that it waits.
    case "approval.requested":
    case "ext.approval.relayed": {
      const owner = fields(p.owner);
      if (owner.kind === "user" && owner.id === reader) return evt;
      const { worker, name, agentId } = fields(p.relay);
      return show({ ...Object.fromEntries(SHOWN_OF_APPROVAL.filter((key) => key in p).map((key) => [key, p[key]])), ...(p.relay ? { relay: { worker, name, agentId } } : {}) });
    }
    // Why the automatic review leaves a call to a person.
    case "ext.permission.review": {
      if (p.decision !== "ask") return evt;
      const { reason: _, ...rest } = p;
      return show(rest);
    }
    case "ext.approval.applied": {
      const { answer: _, ...rest } = p;
      return show(rest);
    }
    // LM's own notice to an Orchestrator that a call waits. It quotes the call.
    case "message.user":
      return evt.author.kind === "agent" && evt.author.id.startsWith("approval:") ? null : evt;
    // A summary quotes what the tools answered. No app shows it.
    case "session.compacted": {
      const { summary: _, ...rest } = p;
      return show(rest);
    }
    default: return evt;
  }
}
